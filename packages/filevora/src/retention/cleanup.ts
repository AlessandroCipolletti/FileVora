import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { sweepStaleHlsPackages } from '../hls/cleanup.js';
import type { Sql } from '../metadata/sqlite.js';
import {
  claimContentRelease,
  contentOwnedAmong,
  deleteExclusiveFileObjects,
  detachContent,
  finalizeContentRelease,
  isContentTreeObjectKey,
} from '../server/content-ref.js';
import { deleteKeys } from '../storage/batch-delete.js';
import { readAll } from '../storage/stage.js';
import type { StorageDriver } from '../types/index.js';
import type { RetentionInput } from './plan.js';
import { planRetention, type RetentionRow } from './plan.js';

export interface CleanupReport {
  dryRun: boolean;
  filesEligible: number;
  bytesEligible: number;
  filesDeleted: number;
  /** Additive: files permanently removed because trash purge_after elapsed. */
  trashPurged: number;
  /** Additive: live files moved into trash (retention grace > 0). */
  filesTrashed: number;
  /**
   * Additive, experimental (HLS output): stale HLS packages removed by the
   * package sweep. 0 in a dry run. Absent when cleanup ran without storage.
   */
  hlsPackagesDeleted?: number;
  items: Array<{ fileId: string; bytes: number; reason: string }>;
  orphans: Array<{ path: string; reason: string }>;
}

const DAY_MS = 86_400_000;

const SELECT_COLS =
  'id, bytes, pinned, created_at, deleted_at, grace_until, trashed_at, purge_after, trash_reason, last_touch_at, last_accessed_at, original_object_key, content_id, tenant_id, owner_id, url_salt';

/**
 * Delete expired assets and old orphan files.
 * Retention with gracePeriodDays > 0 moves candidates to trash (reason
 * retention). gracePeriodDays = 0 still purges immediately. Expired trash
 * is purged even when retention.enabled is false.
 */
export async function runCleanup(input: {
  sql: Sql;
  root?: string;
  retention: RetentionInput & { cleanupIntervalMinutes: number };
  uploadTtlSeconds: number;
  tenantId?: string;
  /** Stored mode only: also drop search vectors of assets whose bytes are removed. */
  purgeEmbeddings?: boolean;
  dryRun?: boolean;
  nowMs?: number;
  storage?: StorageDriver;
  /**
   * Custom presets that combine stills with `video.hls` (`combinedHlsPresetNames`):
   * the stale HLS package sweep also visits files with one of these presets.
   */
  hlsPresetNames?: readonly string[];
  remove?: (key: string) => Promise<void>;
  /**
   * Prefer FileService.purgeFile so audit/delivery cache stay consistent.
   * When omitted, cleanup performs an equivalent tombstone + object delete.
   */
  purgeAsset?: (row: RetentionRow, reason: string) => Promise<boolean>;
  /** Prefer FileService trash path; when omitted, sets trash columns in SQL. */
  trashForRetention?: (
    row: RetentionRow,
    purgeAfterIso: string,
  ) => Promise<boolean>;
}): Promise<CleanupReport> {
  const now = input.nowMs ?? Date.now();
  const dryRun = Boolean(input.dryRun);
  const rows = await input.sql.all<RetentionRow>(
    input.tenantId
      ? `SELECT ${SELECT_COLS} FROM files WHERE tenant_id = ?`
      : `SELECT ${SELECT_COLS} FROM files`,
    input.tenantId ? [input.tenantId] : [],
  );
  const plan = planRetention(rows, input.retention, now);
  let filesDeleted = 0;
  let trashPurged = 0;
  let filesTrashed = 0;
  if (!dryRun) {
    for (const item of plan) {
      const row = rows.find((candidate) => candidate.id === item.fileId);
      if (!row) continue;
      if (item.reason === 'trash-expired') {
        const purged = await purgeRetentionAsset(input, row, item.reason);
        if (purged) {
          filesDeleted += 1;
          trashPurged += 1;
        }
        continue;
      }
      const immediate = input.retention.gracePeriodDays === 0;
      if (immediate) {
        const purged = await purgeRetentionAsset(input, row, item.reason);
        if (purged) filesDeleted += 1;
        continue;
      }
      const purgeAfter = new Date(
        now + input.retention.gracePeriodDays * DAY_MS,
      ).toISOString();
      const trashed = input.trashForRetention
        ? await input.trashForRetention(row, purgeAfter)
        : await moveToRetentionTrash(input.sql, row, purgeAfter, now);
      if (trashed) filesTrashed += 1;
    }
  }
  const orphans = await orphanFiles(input, now);
  let hlsPackagesDeleted: number | undefined;
  if (input.storage) {
    hlsPackagesDeleted = 0;
    if (!dryRun) {
      // A sweep failure must not fail retention; the next run retries.
      const swept = await sweepStaleHlsPackages({
        sql: input.sql,
        storage: input.storage,
        now: new Date(now),
        ...(input.tenantId ? { tenantId: input.tenantId } : {}),
        ...(input.hlsPresetNames ? { presetNames: input.hlsPresetNames } : {}),
      }).catch(() => undefined);
      hlsPackagesDeleted = swept?.deletedPackages ?? 0;
    }
  }
  if (!dryRun) {
    await removeKeys(
      input,
      orphans.map((orphan) => orphan.path),
    );
    for (const orphan of orphans) {
      if (orphan.reason === 'incomplete-upload') {
        await input.sql.run(
          `UPDATE files SET upload_state = 'expired', processing_state = 'deleted', deleted_at = ?, updated_at = ? WHERE original_object_key = ?`,
          [
            new Date(now).toISOString(),
            new Date(now).toISOString(),
            orphan.path,
          ],
        );
      }
    }
    if (plan.length > 0 || orphans.length > 0) {
      const line = `${JSON.stringify({ at: new Date(now).toISOString(), files: plan.map((item) => item.fileId), orphans: orphans.map((item) => item.path) })}\n`;
      if (input.storage) {
        const key = '.filevora/cleanup.log';
        const head = await input.storage.headObject(key);
        const previous = head
          ? Buffer.from(
              await readAll(await input.storage.getObject(key)),
            ).toString('utf8')
          : '';
        await input.storage.putObject({
          key,
          body: Buffer.from(previous + line),
          contentType: 'text/plain',
        });
      } else if (input.root) {
        const logDir = path.join(input.root, '.filevora');
        await mkdir(logDir, { recursive: true });
        await appendFile(path.join(logDir, 'cleanup.log'), line);
      }
    }
  }
  return {
    dryRun,
    filesEligible: plan.length,
    bytesEligible: plan.reduce((sum, item) => sum + item.bytes, 0),
    filesDeleted: dryRun ? 0 : filesDeleted,
    trashPurged: dryRun ? 0 : trashPurged,
    filesTrashed: dryRun ? 0 : filesTrashed,
    ...(hlsPackagesDeleted !== undefined ? { hlsPackagesDeleted } : {}),
    items: plan.map((item) => ({
      fileId: item.fileId,
      bytes: item.bytes,
      reason: item.reason,
    })),
    orphans,
  };
}

async function purgeRetentionAsset(
  input: {
    sql: Sql;
    root?: string;
    storage?: StorageDriver;
    remove?: (key: string) => Promise<void>;
    purgeEmbeddings?: boolean;
    nowMs?: number;
    purgeAsset?: (row: RetentionRow, reason: string) => Promise<boolean>;
  },
  row: RetentionRow,
  reason: string,
): Promise<boolean> {
  if (input.purgeAsset) {
    return input.purgeAsset(row, reason);
  }
  return purgeAssetInline(input, row, reason);
}

async function purgeAssetInline(
  input: {
    sql: Sql;
    root?: string;
    storage?: StorageDriver;
    remove?: (key: string) => Promise<void>;
    purgeEmbeddings?: boolean;
  },
  row: RetentionRow,
  _reason: string,
): Promise<boolean> {
  const now = new Date().toISOString();
  const fromTrash = Boolean(row.trashed_at);
  const claimSql = fromTrash
    ? `UPDATE files SET deleted_at = ?, processing_state = 'deleted', updated_at = ?,
        trashed_at = NULL, purge_after = NULL, trash_reason = NULL, trashed_by = NULL
       WHERE id = ? AND deleted_at IS NULL AND trashed_at IS NOT NULL
         AND purge_after IS NOT NULL AND purge_after <= ?`
    : `UPDATE files SET deleted_at = ?, processing_state = 'deleted', updated_at = ?,
        trashed_at = NULL, purge_after = NULL, trash_reason = NULL, trashed_by = NULL
       WHERE id = ? AND deleted_at IS NULL AND trashed_at IS NULL`;
  const claimParams = fromTrash ? [now, now, row.id, now] : [now, now, row.id];
  let contentId = row.content_id ?? null;
  let release = false;
  let claimed = false;
  await input.sql.transaction(async () => {
    await input.sql.run(claimSql, claimParams);
    const updated = await input.sql.get<{
      deleted_at: string | null;
      content_id: string | null;
    }>('SELECT deleted_at, content_id FROM files WHERE id = ?', [row.id]);
    if (!updated || updated.deleted_at !== now) return;
    claimed = true;
    contentId = updated.content_id ?? contentId;
    if (contentId) {
      const detached = await detachContent(input.sql, contentId);
      release = detached.release;
    }
    await input.sql.run(
      `UPDATE variants SET status = 'deleted' WHERE file_id = ?`,
      [row.id],
    );
    if (input.purgeEmbeddings) {
      await input.sql.run(
        'DELETE FROM filevora_asset_embeddings WHERE asset_id = ?',
        [row.id],
      );
    }
  });
  if (!claimed) return false;
  if (input.storage && row.tenant_id) {
    await deleteExclusiveFileObjects(input.sql, input.storage, {
      tenantId: row.tenant_id,
      fileId: row.id,
      originalKey: row.original_object_key,
      contentId,
    }).catch(() => undefined);
    if (contentId && release) {
      await finalizeContentRelease(input.sql, input.storage, contentId).catch(
        () => undefined,
      );
    }
    return true;
  }
  const keys = await input.sql.all<{ storage_key: string }>(
    'SELECT storage_key FROM variants WHERE file_id = ?',
    [row.id],
  );
  const candidates = [
    ...(row.original_object_key ? [row.original_object_key] : []),
    ...keys.map((key) => key.storage_key),
  ];
  const owned = contentId
    ? await contentOwnedAmong(input.sql, candidates)
    : new Set<string>();
  await removeKeys(
    input,
    candidates.filter(
      (key) => key && !owned.has(key) && !isContentTreeObjectKey(key),
    ),
  );
  if (contentId && release) {
    const claim = await claimContentRelease(input.sql, contentId);
    if (claim) await removeKeys(input, claim.keys);
  }
  return true;
}

async function moveToRetentionTrash(
  sql: Sql,
  row: RetentionRow,
  purgeAfterIso: string,
  nowMs: number,
): Promise<boolean> {
  const stamp = new Date(nowMs).toISOString();
  const salt = randomBytes(16).toString('hex');
  await sql.run(
    `UPDATE files SET trashed_at = ?, purge_after = ?, trash_reason = 'retention',
      trashed_by = NULL, url_salt = ?, updated_at = ?
     WHERE id = ? AND deleted_at IS NULL AND trashed_at IS NULL`,
    [stamp, purgeAfterIso, salt, stamp, row.id],
  );
  const updated = await sql.get<{ url_salt: string | null }>(
    'SELECT url_salt FROM files WHERE id = ?',
    [row.id],
  );
  return Boolean(updated && updated.url_salt === salt);
}

/** Best-effort removal; failures are ignored as before. Storage deletes are batched. */
async function removeKeys(
  input: {
    root?: string;
    storage?: StorageDriver;
    remove?: (key: string) => Promise<void>;
  },
  keys: string[],
): Promise<void> {
  if (keys.length === 0) return;
  if (input.remove) {
    for (const key of keys) await input.remove(key).catch(() => undefined);
    return;
  }
  if (input.storage) {
    await deleteKeys(input.storage, keys);
    return;
  }
  if (input.root) {
    for (const key of keys) {
      await rm(path.join(input.root, key), { force: true }).catch(
        () => undefined,
      );
    }
  }
}

async function orphanFiles(
  input: {
    root?: string;
    retention: { cleanupIntervalMinutes: number };
    uploadTtlSeconds: number;
    sql: Sql;
    storage?: StorageDriver;
  },
  now: number,
): Promise<Array<{ path: string; reason: string }>> {
  const minAge = Math.max(input.retention.cleanupIntervalMinutes, 1) * 60_000;
  const found: Array<{ path: string; reason: string }> = [];
  if (input.storage) {
    const listed = await input.storage.list('');
    const groups = new Map<string, typeof listed>();
    for (const item of listed) {
      if (item.key.startsWith('.')) continue;
      const folder = item.key.split('/')[0] ?? '';
      if (!folder || folder.startsWith('.')) continue;
      const list = groups.get(folder) ?? [];
      list.push(item);
      groups.set(folder, list);
    }
    for (const items of groups.values()) {
      if (items.some((item) => path.basename(item.key).includes('_original.')))
        continue;
      for (const item of items) {
        const name = path.basename(item.key);
        if (name.startsWith('.')) continue;
        // Content trees live at `{tenantPath}/c/{contentId}/` and are removed
        // only by a content release, never as version-without-original orphans.
        if (isContentTreeObjectKey(item.key)) continue;
        // An object of unknown age may be an upload in flight: keep it. (A
        // missing date used to count as 1970, so it was deleted at once.)
        const modified = item.modifiedAt
          ? Date.parse(item.modifiedAt)
          : Number.NaN;
        if (!Number.isFinite(modified) || now - modified < minAge) continue;
        found.push({
          path: item.key,
          reason: name.endsWith('.partial')
            ? 'partial-download'
            : 'version-without-original',
        });
      }
    }
  } else if (input.root) {
    const folders = await readdir(input.root, { withFileTypes: true }).catch(
      () => [],
    );
    for (const folder of folders) {
      if (!folder.isDirectory() || folder.name.startsWith('.')) continue;
      const dir = path.join(input.root, folder.name);
      const names = await readdir(dir).catch(() => [] as string[]);
      const hasOriginal = names.some((name) => name.includes('_original.'));
      if (hasOriginal) continue;
      for (const name of names) {
        if (name.startsWith('.')) continue;
        const full = path.join(dir, name);
        const info = await stat(full).catch(() => undefined);
        if (!info?.isFile()) continue;
        if (now - info.mtimeMs < minAge) continue;
        const reason = name.endsWith('.partial')
          ? 'partial-download'
          : 'version-without-original';
        found.push({ path: path.join(folder.name, name), reason });
      }
    }
  }
  const stale = await input.sql
    .all<{
      id: string;
      created_at: string;
      original_object_key: string | null;
    }>(
      `SELECT id, created_at, original_object_key FROM files WHERE upload_state IN ('authorized', 'uploading')`,
    )
    .catch(() => []);
  for (const row of stale) {
    if (now - Date.parse(row.created_at) < input.uploadTtlSeconds * 1000)
      continue;
    if (row.original_object_key) {
      found.push({
        path: row.original_object_key,
        reason: 'incomplete-upload',
      });
    }
  }
  return found;
}
