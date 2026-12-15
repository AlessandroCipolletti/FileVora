/**
 * Content reference counts (ADR 0039).
 *
 * `ref_count` is live and trashed files (`deleted_at IS NULL`). Object bytes
 * are deleted only after commit, and only when a locked re-check still shows
 * `ref_count` 0 and `purge_state` pending. A concurrent attach sets
 * `purge_state` back to `active` and keeps the objects.
 *
 * Callers pass the host `Sql` (table names `files` / `variants`). Postgres and
 * MySQL lock the content row with `SELECT … FOR UPDATE` inside the caller's
 * transaction. SQLite uses that transaction's `BEGIN IMMEDIATE` and updates
 * with a compare on `ref_count`.
 */
import { randomBytes } from 'node:crypto';
import { fail } from '../errors/error.js';
import { assetObjectKey, assertContentId, nowIso, tenantPath } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import { deleteByPrefix, deleteKeys } from '../storage/batch-delete.js';
import { readAll } from '../storage/stage.js';
import type { StorageDriver } from '../types/index.js';

interface ContentRow {
  id: string;
  tenant_id: string;
  storage_key: string | null;
  ref_count: number;
  purge_state: string;
}

export interface ContentReleaseClaim {
  contentId: string;
  tenantId: string;
  keys: string[];
  /** `{tenantPath}/c/{contentId}/` */
  prefix: string;
}

export interface SharedReplacePlan {
  /** Key the caller must write. Never a shared content key. */
  key: string;
  /** The previous object is still referenced. Do not delete it. */
  preserveSource: boolean;
  contentId: string | null;
  /** Detach hit zero. Claim and delete content objects after the new bytes land. */
  release: boolean;
}

/** Second path segment is `c`: `{tenantPath}/c/{contentId}/…`. */
export function isContentTreeObjectKey(key: string): boolean {
  const slash = key.indexOf('/');
  if (slash <= 0) return false;
  return key.startsWith('c/', slash + 1);
}

export function contentTreePrefix(tenantId: string, contentId: string): string {
  assertContentId(contentId);
  return `${tenantPath(tenantId)}/c/${contentId}/`;
}

async function lockContent(
  sql: Sql,
  contentId: string,
): Promise<ContentRow | undefined> {
  const lock = sql.dialect === 'sqlite' ? '' : ' FOR UPDATE';
  const row = await sql.get<ContentRow>(
    `SELECT id, tenant_id, storage_key, ref_count, purge_state
     FROM filevora_contents WHERE id = ?${lock}`,
    [contentId],
  );
  if (!row) return undefined;
  return { ...row, ref_count: Number(row.ref_count) };
}

/**
 * Lock, apply `change`, and confirm the compare on `ref_count` stuck.
 * The caller's transaction (or the one this helper starts) holds the lock.
 */
async function writeRefCount(
  sql: Sql,
  contentId: string,
  change: (row: ContentRow) => { next: number; purgeState: string },
): Promise<ContentRow | undefined> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const row = await lockContent(sql, contentId);
    if (!row) return undefined;
    const { next, purgeState } = change(row);
    await sql.run(
      `UPDATE filevora_contents
       SET ref_count = ?, purge_state = ?, updated_at = ?
       WHERE id = ? AND ref_count = ?`,
      [next, purgeState, nowIso(), contentId, row.ref_count],
    );
    const check = await lockContent(sql, contentId);
    if (check && check.ref_count === next && check.purge_state === purgeState) {
      return check;
    }
  }
  throw fail('STORAGE_UNAVAILABLE', {
    message: 'The content reference could not be updated.',
  });
}

/** Lock the content row, resurrect `pending` to `active`, increment `ref_count`. */
export async function attachContent(
  sql: Sql,
  contentId: string,
): Promise<void> {
  await sql.transaction(async () => {
    const updated = await writeRefCount(sql, contentId, (row) => ({
      next: row.ref_count + 1,
      purgeState: 'active',
    }));
    if (!updated) {
      throw fail('NOT_FOUND', { message: 'The content row is gone.' });
    }
  });
}

/**
 * Lock, decrement (never below 0). At 0, set `purge_state` to `pending` and
 * return `{ release: true }`. Does not delete objects.
 */
export async function detachContent(
  sql: Sql,
  contentId: string,
): Promise<{ release: boolean }> {
  if (!contentId) return { release: false };
  return sql.transaction(async () => {
    const updated = await writeRefCount(sql, contentId, (row) => {
      const next = row.ref_count > 0 ? row.ref_count - 1 : 0;
      return {
        next,
        purgeState: next === 0 ? 'pending' : 'active',
      };
    });
    if (!updated) return { release: false };
    return { release: updated.ref_count === 0 };
  });
}

/**
 * Lock. When `ref_count` is 0 and `purge_state` is `pending`, delete the
 * content row and its versions and return the keys to delete after commit.
 * When the refcount went back up, return nothing.
 */
export async function claimContentRelease(
  sql: Sql,
  contentId: string,
): Promise<ContentReleaseClaim | undefined> {
  return sql.transaction(async () => {
    const row = await lockContent(sql, contentId);
    if (!row || row.ref_count !== 0 || row.purge_state !== 'pending') {
      return undefined;
    }
    const versions = await sql.all<{ storage_key: string }>(
      `SELECT storage_key FROM filevora_content_versions WHERE content_id = ?`,
      [contentId],
    );
    const keys = [
      ...(row.storage_key ? [row.storage_key] : []),
      ...versions
        .map((version) => version.storage_key)
        .filter((key) => Boolean(key)),
    ];
    await sql.run(
      `DELETE FROM filevora_contents
       WHERE id = ? AND ref_count = 0 AND purge_state = 'pending'`,
      [contentId],
    );
    const still = await sql.get<{ id: string }>(
      `SELECT id FROM filevora_contents WHERE id = ?`,
      [contentId],
    );
    if (still) return undefined;
    await sql.run(
      `DELETE FROM filevora_content_versions WHERE content_id = ?`,
      [contentId],
    );
    return {
      contentId,
      tenantId: row.tenant_id,
      keys,
      prefix: contentTreePrefix(row.tenant_id, contentId),
    };
  });
}

async function objectBytes(
  storage: StorageDriver,
  key: string,
): Promise<number> {
  const head = await storage.headObject(key);
  return head?.bytes ?? 0;
}

/** Delete claimed keys and the content prefix. Missing keys are success. */
export async function deleteClaimedContent(
  storage: StorageDriver,
  claim: ContentReleaseClaim,
): Promise<number> {
  const listed = await storage.list(claim.prefix);
  const seen = new Set<string>();
  let bytes = 0;
  for (const item of listed) {
    if (!item.key.startsWith(claim.prefix)) continue;
    seen.add(item.key);
    bytes += item.bytes;
  }
  for (const key of claim.keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    bytes += await objectBytes(storage, key);
  }
  await deleteKeys(storage, claim.keys);
  await deleteByPrefix(storage, claim.prefix);
  return bytes;
}

/**
 * After the detach transaction commits: claim the release and delete content
 * objects only when the refcount is still 0. A lost race deletes nothing.
 */
export async function finalizeContentRelease(
  sql: Sql,
  storage: StorageDriver,
  contentId: string,
): Promise<{ released: boolean; bytesFreed: number }> {
  const claim = await claimContentRelease(sql, contentId);
  if (!claim) return { released: false, bytesFreed: 0 };
  const bytesFreed = await deleteClaimedContent(storage, claim);
  return { released: true, bytesFreed };
}

async function contentStorageKeys(
  sql: Sql,
  contentId: string,
): Promise<string[]> {
  const content = await sql.get<{ storage_key: string | null }>(
    `SELECT storage_key FROM filevora_contents WHERE id = ?`,
    [contentId],
  );
  const versions = await sql.all<{ storage_key: string }>(
    `SELECT storage_key FROM filevora_content_versions WHERE content_id = ?`,
    [contentId],
  );
  const keys: string[] = [];
  if (content?.storage_key) keys.push(content.storage_key);
  for (const version of versions) {
    if (version.storage_key) keys.push(version.storage_key);
  }
  return keys;
}

const OWNED_CHUNK = 80;

/** True when any key is a content original or content version object. */
export async function contentOwnsAnyKey(
  sql: Sql,
  keys: readonly string[],
): Promise<boolean> {
  const owned = await contentOwnedAmong(sql, keys);
  return owned.size > 0;
}

export async function contentOwnsKey(sql: Sql, key: string): Promise<boolean> {
  if (!key) return false;
  return contentOwnsAnyKey(sql, [key]);
}

/** Subset of `keys` stored on a content row or content version. */
export async function contentOwnedAmong(
  sql: Sql,
  keys: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(keys.filter((key) => key))];
  const owned = new Set<string>();
  for (let index = 0; index < unique.length; index += OWNED_CHUNK) {
    const slice = unique.slice(index, index + OWNED_CHUNK);
    const marks = slice.map(() => '?').join(', ');
    const contents = await sql.all<{ storage_key: string }>(
      `SELECT storage_key FROM filevora_contents WHERE storage_key IN (${marks})`,
      slice,
    );
    const versions = await sql.all<{ storage_key: string }>(
      `SELECT storage_key FROM filevora_content_versions WHERE storage_key IN (${marks})`,
      slice,
    );
    for (const row of contents) owned.add(row.storage_key);
    for (const row of versions) owned.add(row.storage_key);
  }
  return owned;
}

/**
 * Delete this file's exclusive `{tenantPath}/{fileId}_` objects.
 * `contentId` null keeps today's prefix delete, including the original key.
 * A set content id never passes a content key to that delete.
 */
export async function deleteExclusiveFileObjects(
  sql: Sql,
  storage: StorageDriver,
  input: {
    tenantId: string;
    fileId: string;
    originalKey: string | null;
    contentId: string | null;
  },
): Promise<{ bytesFreed: number }> {
  const prefix = `${tenantPath(input.tenantId)}/${input.fileId}_`;
  if (!input.contentId) {
    await deleteByPrefix(storage, prefix, {
      alsoDelete: input.originalKey ? [input.originalKey] : [],
    });
    return { bytesFreed: 0 };
  }
  const protectedKeys = new Set(await contentStorageKeys(sql, input.contentId));
  const protect = (key: string) =>
    protectedKeys.has(key) || isContentTreeObjectKey(key);
  const listed = await storage.list(prefix);
  let bytesFreed = 0;
  for (const item of listed) {
    if (!item.key.startsWith(prefix) || protect(item.key)) continue;
    bytesFreed += item.bytes;
  }
  const variants = await sql.all<{ storage_key: string }>(
    `SELECT storage_key FROM variants WHERE file_id = ?`,
    [input.fileId],
  );
  const also: string[] = [];
  const seen = new Set<string>();
  for (const key of [
    ...(input.originalKey ? [input.originalKey] : []),
    ...variants.map((row) => row.storage_key),
  ]) {
    if (!key || seen.has(key) || key.startsWith(prefix) || protect(key)) {
      continue;
    }
    seen.add(key);
    also.push(key);
    bytesFreed += await objectBytes(storage, key);
  }
  await deleteByPrefix(storage, prefix, {
    keep: (key) => protect(key),
    alsoDelete: also,
  });
  return { bytesFreed };
}

interface SharedKeyInfo {
  shared: boolean;
  contentId: string | null;
  original: boolean;
}

async function sharedKeyInfo(
  sql: Sql,
  key: string,
  fileId: string,
): Promise<SharedKeyInfo> {
  if (!key) return { shared: false, contentId: null, original: false };
  const content = await sql.get<{ id: string }>(
    `SELECT id FROM filevora_contents WHERE storage_key = ?`,
    [key],
  );
  if (content) {
    return { shared: true, contentId: content.id, original: true };
  }
  const version = await sql.get<{ content_id: string }>(
    `SELECT content_id FROM filevora_content_versions WHERE storage_key = ?`,
    [key],
  );
  if (version) {
    return { shared: true, contentId: version.content_id, original: false };
  }
  if (isContentTreeObjectKey(key)) {
    return { shared: true, contentId: null, original: false };
  }
  const otherFile = await sql.get<{ id: string }>(
    `SELECT id FROM files
     WHERE original_object_key = ? AND id <> ? AND deleted_at IS NULL`,
    [key, fileId],
  );
  if (otherFile) return { shared: true, contentId: null, original: false };
  const otherVariant = await sql.get<{ file_id: string }>(
    `SELECT v.file_id FROM variants v
     JOIN files f ON f.id = v.file_id
     WHERE v.storage_key = ? AND v.file_id <> ?
       AND f.deleted_at IS NULL AND v.status <> 'deleted'`,
    [key, fileId],
  );
  if (otherVariant) return { shared: true, contentId: null, original: false };
  return { shared: false, contentId: null, original: false };
}

async function copyStoredObject(
  storage: StorageDriver,
  from: string,
  to: string,
): Promise<void> {
  if (from === to) return;
  const head = await storage.headObject(from);
  const body = await readAll(await storage.getObject(from));
  await storage.putObject({
    key: to,
    body,
    ...(head?.contentType ? { contentType: head.contentType } : {}),
  });
}

/**
 * Before an in-place overwrite of a shared key: copy to a file-private key,
 * point only this file's row at it, and clear `content_version_id`.
 * `detachFile` drops the file's content reference (transform replace).
 * Overwriting the content original detaches even for the sole referrer.
 * The caller writes the new bytes to `plan.key` and must not delete a
 * preserved source.
 */
export async function prepareSharedReplace(
  sql: Sql,
  storage: StorageDriver,
  input: {
    tenantId: string;
    fileId: string;
    sourceKey: string;
    preferredKey: string;
    extension: string;
    detachFile: boolean;
  },
): Promise<SharedReplacePlan> {
  const sourceInfo = await sharedKeyInfo(sql, input.sourceKey, input.fileId);
  const preferredInfo =
    input.preferredKey === input.sourceKey
      ? sourceInfo
      : await sharedKeyInfo(sql, input.preferredKey, input.fileId);
  const file = await sql.get<{ content_id: string | null }>(
    `SELECT content_id FROM files WHERE id = ?`,
    [input.fileId],
  );
  const sourceUnsafe =
    sourceInfo.shared || isContentTreeObjectKey(input.sourceKey);
  const preferredUnsafe =
    preferredInfo.shared || isContentTreeObjectKey(input.preferredKey);
  const mustMove = sourceUnsafe || preferredUnsafe || Boolean(file?.content_id);
  if (!mustMove) {
    return {
      key: input.preferredKey,
      preserveSource: false,
      contentId: null,
      release: false,
    };
  }
  let key = input.preferredKey;
  if (preferredUnsafe || (key === input.sourceKey && sourceUnsafe)) {
    key = assetObjectKey(
      input.tenantId,
      input.fileId,
      `cow${randomBytes(4).toString('hex')}`,
      input.extension,
    );
  }
  if ((sourceUnsafe || preferredUnsafe) && key === input.sourceKey) {
    throw fail('STORAGE_UNAVAILABLE', {
      message: 'Could not copy the shared object aside.',
    });
  }
  if (key !== input.sourceKey && input.sourceKey) {
    await copyStoredObject(storage, input.sourceKey, key);
  }
  const detachId =
    file?.content_id &&
    (input.detachFile ||
      (sourceInfo.original && sourceInfo.contentId === file.content_id))
      ? file.content_id
      : null;
  let release = false;
  await sql.transaction(async () => {
    if (key !== input.sourceKey && input.sourceKey) {
      await sql.run(
        `UPDATE variants SET storage_key = ?, content_version_id = NULL
         WHERE file_id = ? AND storage_key = ?`,
        [key, input.fileId, input.sourceKey],
      );
      await sql.run(
        `UPDATE files SET original_object_key = ?, updated_at = ?
         WHERE id = ? AND original_object_key = ?`,
        [key, nowIso(), input.fileId, input.sourceKey],
      );
    } else if (sourceInfo.shared || preferredInfo.shared) {
      await sql.run(
        `UPDATE variants SET content_version_id = NULL
         WHERE file_id = ? AND storage_key = ?`,
        [input.fileId, key],
      );
    }
    if (detachId) {
      await sql.run(
        `UPDATE files SET content_id = NULL, updated_at = ? WHERE id = ?`,
        [nowIso(), input.fileId],
      );
      const detached = await detachContent(sql, detachId);
      release = detached.release;
    }
  });
  return {
    key,
    preserveSource: sourceUnsafe,
    contentId: detachId,
    release,
  };
}

/**
 * Put `body` without overwriting a shared key. Returns the key that holds
 * the new bytes (a private copy when `key` was shared).
 */
export async function putReplacingSharedKey(
  sql: Sql,
  storage: StorageDriver,
  input: {
    tenantId: string;
    fileId: string;
    key: string;
    body: Uint8Array;
    contentType: string;
    extension: string;
  },
): Promise<string> {
  const info = await sharedKeyInfo(sql, input.key, input.fileId);
  if (!info.shared && !isContentTreeObjectKey(input.key)) {
    await storage.putObject({
      key: input.key,
      body: input.body,
      contentType: input.contentType,
    });
    return input.key;
  }
  // New content-tree slots have no object yet; copy-aside would read a missing key.
  if (isContentTreeObjectKey(input.key)) {
    const existing = await storage.headObject(input.key);
    if (!existing) {
      await storage.putObject({
        key: input.key,
        body: input.body,
        contentType: input.contentType,
      });
      return input.key;
    }
  }
  const prepared = await prepareSharedReplace(sql, storage, {
    tenantId: input.tenantId,
    fileId: input.fileId,
    sourceKey: input.key,
    preferredKey: input.key,
    extension: input.extension,
    detachFile: false,
  });
  await storage.putObject({
    key: prepared.key,
    body: input.body,
    contentType: input.contentType,
  });
  if (prepared.release && prepared.contentId) {
    await finalizeContentRelease(sql, storage, prepared.contentId);
  }
  return prepared.key;
}
