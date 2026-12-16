/**
 * Dedup scan and backfill (ADR 0039 step 06). Read-only scan; backfill registers
 * content rows on existing keys and optional collapse deletes redundant copies.
 */
import type { ResolvedConfig } from '../config/load.js';
import { createId, nowIso, sha256 } from '../ids.js';
import { openBackend } from '../metadata/backend.js';
import type { Sql } from '../metadata/sqlite.js';
import {
  attachContent,
  deleteExclusiveFileObjects,
} from '../server/content-ref.js';
import { NOT_TOMBSTONE_PREDICATE } from '../server/live-file.js';
import { openStorage, readAll } from '../storage/stage.js';
import type { StorageDriver } from '../types/index.js';

const BATCH = 200;
const SAMPLE_REFCOUNT = 20;

interface ContentRow {
  id: string;
  tenant_id: string;
  checksum: string;
  bytes: number;
  detected_mime: string;
  storage_key: string | null;
  ref_count: number;
}

interface FileRow {
  id: string;
  tenant_id: string;
  checksum: string | null;
  bytes: number;
  detected_mime: string | null;
  original_object_key: string | null;
  content_id: string | null;
  text_content: string | null;
  created_at: string;
}

interface VariantRow {
  id: string;
  file_id: string;
  name: string;
  recipe_id: string;
  recipe_version: number;
  storage_key: string;
  mime: string;
  bytes: number;
  checksum: string;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  status: string;
  metadata_json: string | null;
  content_version_id: string | null;
}

export interface DedupScanReport {
  ok: true;
  groups: number;
  files: number;
  logicalBytes: number;
  potentialSavingsBytes: number;
  tenantId?: string;
}

export interface DedupBackfillReport {
  ok: true;
  dryRun: boolean;
  collapse: boolean;
  contentsRegistered: number;
  filesLinked: number;
  groupsCollapsed: number;
  filesRepointed: number;
  objectsDeleted: number;
  bytesDeleted: number;
  errors: Array<{ message: string; fileIds?: string[] }>;
  tenantId?: string;
}

interface GroupKey {
  tenantId: string;
  checksum: string;
  bytes: number;
  detectedMime: string;
}

interface GroupAgg {
  fileCount: number;
}

function tenantClause(tenantId: string | undefined, params: unknown[]): string {
  if (!tenantId) return '';
  params.push(tenantId);
  return ' AND tenant_id = ?';
}

async function aggregateDuplicateGroups(
  sql: Sql,
  tenantId?: string,
): Promise<Map<string, GroupAgg>> {
  const params: unknown[] = [];
  const rows = await sql.all<{
    tenant_id: string;
    checksum: string;
    bytes: number;
    detected_mime: string | null;
    file_count: number;
  }>(
    `SELECT tenant_id, checksum, bytes, detected_mime, COUNT(*) AS file_count
     FROM files
     WHERE ${NOT_TOMBSTONE_PREDICATE}
       AND checksum IS NOT NULL
       AND detected_mime IS NOT NULL${tenantClause(tenantId, params)}
     GROUP BY tenant_id, checksum, bytes, detected_mime
     HAVING COUNT(*) >= 2`,
    params,
  );
  const map = new Map<string, GroupAgg>();
  for (const row of rows) {
    const detectedMime = row.detected_mime ?? '';
    const key = groupKey({
      tenantId: row.tenant_id,
      checksum: row.checksum,
      bytes: Number(row.bytes),
      detectedMime,
    });
    map.set(key, { fileCount: Number(row.file_count) });
  }
  return map;
}

function groupKey(group: GroupKey): string {
  return `${group.tenantId}\0${group.checksum}\0${group.bytes}\0${group.detectedMime}`;
}

function parseGroupKey(key: string): GroupKey {
  const parts = key.split('\0');
  if (parts.length !== 4) {
    throw new Error('Invalid dedup group key.');
  }
  return {
    tenantId: parts[0]!,
    checksum: parts[1]!,
    bytes: Number(parts[2]),
    detectedMime: parts[3]!,
  };
}

export async function runDedupScan(
  config: ResolvedConfig,
  input: { tenantId?: string } = {},
): Promise<DedupScanReport> {
  const sql = await openBackend(config);
  try {
    const groups = await aggregateDuplicateGroups(sql, input.tenantId);
    let files = 0;
    let logicalBytes = 0;
    let potentialSavingsBytes = 0;
    for (const [key, agg] of groups) {
      const parsed = parseGroupKey(key);
      files += agg.fileCount;
      logicalBytes += agg.fileCount * parsed.bytes;
      potentialSavingsBytes += (agg.fileCount - 1) * parsed.bytes;
    }
    return {
      ok: true,
      groups: groups.size,
      files,
      logicalBytes,
      potentialSavingsBytes,
      ...(input.tenantId ? { tenantId: input.tenantId } : {}),
    };
  } finally {
    await sql.close();
  }
}

async function lookupContent(
  sql: Sql,
  tenantId: string,
  checksum: string,
  bytes: number,
): Promise<ContentRow | undefined> {
  const row = await sql.get<ContentRow>(
    `SELECT id, tenant_id, checksum, bytes, detected_mime, storage_key, ref_count
     FROM filevora_contents
     WHERE tenant_id = ? AND checksum = ? AND bytes = ?`,
    [tenantId, checksum, bytes],
  );
  if (!row) return undefined;
  return { ...row, ref_count: Number(row.ref_count) };
}

async function insertContentAtZero(
  sql: Sql,
  input: {
    tenantId: string;
    checksum: string;
    bytes: number;
    detectedMime: string;
    storageKey: string | null;
  },
): Promise<ContentRow> {
  const id = createId('cnt');
  const now = nowIso();
  await sql.run(
    `INSERT INTO filevora_contents (
      id, tenant_id, checksum, bytes, detected_mime, storage_key,
      ref_count, purge_state, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 0, 'active', ?, ?)`,
    [
      id,
      input.tenantId,
      input.checksum,
      input.bytes,
      input.detectedMime,
      input.storageKey,
      now,
      now,
    ],
  );
  return {
    id,
    tenant_id: input.tenantId,
    checksum: input.checksum,
    bytes: input.bytes,
    detected_mime: input.detectedMime,
    storage_key: input.storageKey,
    ref_count: 0,
  };
}

function fileEligible(row: FileRow): boolean {
  if (!row.checksum || !row.detected_mime) return false;
  if (row.text_content !== null && row.original_object_key === null)
    return true;
  return Boolean(row.original_object_key);
}

function fileStorageSlot(row: FileRow): string | null {
  if (row.text_content !== null && row.original_object_key === null)
    return null;
  return row.original_object_key;
}

/** Oldest live file in a duplicate identity group; collapse uses the same rule. */
async function canonicalStorageSlotForIdentity(
  sql: Sql,
  tenantId: string,
  checksum: string,
  bytes: number,
  detectedMime: string,
): Promise<string | null> {
  const rows = await sql.all<FileRow>(
    `SELECT id, tenant_id, checksum, bytes, detected_mime, original_object_key,
            content_id, text_content, created_at
     FROM files
     WHERE tenant_id = ? AND ${NOT_TOMBSTONE_PREDICATE}
       AND checksum = ? AND bytes = ? AND detected_mime = ?
     ORDER BY created_at ASC, id ASC`,
    [tenantId, checksum, bytes, detectedMime],
  );
  for (const row of rows) {
    if (!fileEligible(row)) continue;
    return fileStorageSlot(row);
  }
  throw new Error('No eligible file for content identity.');
}

async function registerPass(
  sql: Sql,
  tenantId: string | undefined,
  dryRun: boolean,
  counters: Pick<DedupBackfillReport, 'contentsRegistered' | 'filesLinked'>,
): Promise<void> {
  let cursorTenant = '';
  let cursorId = '';
  for (;;) {
    const params: unknown[] = [];
    const tenantFilter = tenantClause(tenantId, params);
    params.push(cursorTenant, cursorTenant, cursorId, BATCH);
    const rows = await sql.all<FileRow>(
      `SELECT id, tenant_id, checksum, bytes, detected_mime, original_object_key,
              content_id, text_content, created_at
       FROM files
       WHERE ${NOT_TOMBSTONE_PREDICATE}
         AND content_id IS NULL${tenantFilter}
         AND (
           (checksum IS NOT NULL AND detected_mime IS NOT NULL AND original_object_key IS NOT NULL)
           OR (text_content IS NOT NULL AND checksum IS NOT NULL AND detected_mime IS NOT NULL)
         )
         AND (
           tenant_id > ? OR (tenant_id = ? AND id > ?)
         )
       ORDER BY tenant_id ASC, id ASC
       LIMIT ?`,
      params,
    );
    if (rows.length === 0) break;
    const last = rows.at(-1);
    if (!last) break;
    cursorTenant = last.tenant_id;
    cursorId = last.id;

    for (const file of rows) {
      if (file.content_id || !fileEligible(file)) continue;
      const linkOne = async () => {
        const checksum = file.checksum!;
        const mime = file.detected_mime!;
        const slot = fileStorageSlot(file);
        let content = await lookupContent(
          sql,
          file.tenant_id,
          checksum,
          file.bytes,
        );
        if (content && content.detected_mime !== mime) return;
        const canonicalSlot = await canonicalStorageSlotForIdentity(
          sql,
          file.tenant_id,
          checksum,
          file.bytes,
          mime,
        );
        if (!content) {
          counters.contentsRegistered += 1;
          if (dryRun) {
            if (slot === canonicalSlot) counters.filesLinked += 1;
            return;
          }
          try {
            content = await insertContentAtZero(sql, {
              tenantId: file.tenant_id,
              checksum,
              bytes: file.bytes,
              detectedMime: mime,
              storageKey: canonicalSlot,
            });
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            if (!/unique|duplicate|PRIMARY/i.test(message)) throw error;
            content = await lookupContent(
              sql,
              file.tenant_id,
              checksum,
              file.bytes,
            );
            if (!content || content.detected_mime !== mime) return;
          }
        }
        if (!content || slot !== content.storage_key) return;
        counters.filesLinked += 1;
        if (dryRun) return;
        await sql.run(
          `UPDATE files SET content_id = ?, updated_at = ? WHERE id = ? AND content_id IS NULL`,
          [content.id, nowIso(), file.id],
        );
        await attachContent(sql, content.id);
      };
      if (dryRun) await linkOne();
      else await sql.transaction(linkOne);
    }
  }
}

async function listGroupFiles(sql: Sql, group: GroupKey): Promise<FileRow[]> {
  return sql.all<FileRow>(
    `SELECT id, tenant_id, checksum, bytes, detected_mime, original_object_key,
            content_id, text_content, created_at
     FROM files
     WHERE tenant_id = ? AND ${NOT_TOMBSTONE_PREDICATE}
       AND checksum = ? AND bytes = ? AND detected_mime = ?
     ORDER BY created_at ASC, id ASC`,
    [group.tenantId, group.checksum, group.bytes, group.detectedMime],
  );
}

async function verifyCanonicalBytes(
  storage: StorageDriver,
  group: GroupKey,
  canonicalKey: string | null,
  canonicalText: string | null,
): Promise<boolean> {
  if (canonicalKey) {
    const head = await storage.headObject(canonicalKey);
    if (!head) return false;
    const body = await readAll(await storage.getObject(canonicalKey));
    return sha256(body) === group.checksum;
  }
  if (canonicalText !== null) {
    return sha256(new TextEncoder().encode(canonicalText)) === group.checksum;
  }
  return false;
}

async function ensureContentVersion(
  sql: Sql,
  contentId: string,
  tenantId: string,
  variant: VariantRow,
): Promise<string> {
  const existing = await sql.get<{ id: string }>(
    `SELECT id FROM filevora_content_versions
     WHERE content_id = ? AND name = ? AND recipe_id = ? AND recipe_version = ?`,
    [contentId, variant.name, variant.recipe_id, variant.recipe_version],
  );
  if (existing) return existing.id;
  const id = createId('cver');
  const now = nowIso();
  await sql.run(
    `INSERT INTO filevora_content_versions (
      id, content_id, tenant_id, name, recipe_id, recipe_version, storage_key,
      mime, bytes, checksum, width, height, duration_ms, status, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      contentId,
      tenantId,
      variant.name,
      variant.recipe_id,
      variant.recipe_version,
      variant.storage_key,
      variant.mime,
      variant.bytes,
      variant.checksum,
      variant.width,
      variant.height,
      variant.duration_ms,
      variant.status,
      variant.metadata_json,
      now,
    ],
  );
  return id;
}

interface CollapsePlan {
  group: GroupKey;
  existingContentId: string | null;
  canonicalFileId: string;
  canonicalKey: string | null;
  repoint: Array<{ fileId: string; oldOriginalKey: string | null }>;
  objectsToDelete: number;
  bytesToDelete: number;
}

async function planCollapseGroup(
  sql: Sql,
  storage: StorageDriver,
  group: GroupKey,
): Promise<CollapsePlan | { error: string; fileIds: string[] } | null> {
  const files = await listGroupFiles(sql, group);
  if (files.length < 2) return null;

  const content = await lookupContent(
    sql,
    group.tenantId,
    group.checksum,
    group.bytes,
  );
  if (content && content.detected_mime !== group.detectedMime) return null;

  let canonicalFile = files[0]!;
  if (content) {
    const linked = files.find(
      (file) =>
        file.content_id === content.id &&
        fileStorageSlot(file) === content.storage_key,
    );
    if (linked) canonicalFile = linked;
  }

  const canonicalKey =
    content?.storage_key ?? fileStorageSlot(canonicalFile) ?? null;
  const canonicalText =
    canonicalKey === null ? (canonicalFile.text_content ?? null) : null;
  const verified = await verifyCanonicalBytes(
    storage,
    group,
    canonicalKey,
    canonicalText,
  );
  if (!verified) {
    return {
      error:
        'Checksum verification failed for the canonical object; the group was skipped.',
      fileIds: files.map((file) => file.id),
    };
  }

  const repoint: Array<{ fileId: string; oldOriginalKey: string | null }> = [];
  for (const file of files) {
    if (file.id === canonicalFile.id) continue;
    if (
      file.content_id &&
      content &&
      file.content_id === content.id &&
      fileStorageSlot(file) === canonicalKey
    ) {
      continue;
    }
    repoint.push({
      fileId: file.id,
      oldOriginalKey: file.original_object_key,
    });
  }
  if (repoint.length === 0) return null;

  let objectsToDelete = 0;
  let bytesToDelete = 0;
  for (const item of repoint) {
    objectsToDelete += item.oldOriginalKey ? 1 : 0;
    if (item.oldOriginalKey) {
      const head = await storage.headObject(item.oldOriginalKey);
      bytesToDelete += head?.bytes ?? 0;
    }
    const variants = await sql.all<{ storage_key: string }>(
      `SELECT storage_key FROM variants WHERE file_id = ? AND status <> 'deleted'`,
      [item.fileId],
    );
    for (const variant of variants) {
      if (!variant.storage_key) continue;
      if (variant.storage_key === canonicalKey) continue;
      if (content && variant.storage_key === content.storage_key) continue;
      objectsToDelete += 1;
      const head = await storage.headObject(variant.storage_key);
      bytesToDelete += head?.bytes ?? 0;
    }
  }

  return {
    group,
    existingContentId: content?.id ?? canonicalFile.content_id ?? null,
    canonicalFileId: canonicalFile.id,
    canonicalKey,
    repoint,
    objectsToDelete,
    bytesToDelete,
  };
}

async function applyCollapseGroup(
  sql: Sql,
  storage: StorageDriver,
  plan: CollapsePlan,
  dryRun: boolean,
): Promise<{
  filesRepointed: number;
  objectsDeleted: number;
  bytesDeleted: number;
}> {
  if (dryRun) {
    return {
      filesRepointed: plan.repoint.length,
      objectsDeleted: plan.objectsToDelete,
      bytesDeleted: plan.bytesToDelete,
    };
  }

  const deletes: Array<{
    tenantId: string;
    fileId: string;
    oldOriginalKey: string | null;
    contentId: string;
  }> = [];
  let filesRepointed = 0;

  await sql.transaction(async () => {
    let contentId = plan.existingContentId;
    const existing = await lookupContent(
      sql,
      plan.group.tenantId,
      plan.group.checksum,
      plan.group.bytes,
    );
    if (existing && existing.detected_mime === plan.group.detectedMime) {
      contentId = existing.id;
    } else if (!existing) {
      const inserted = await insertContentAtZero(sql, {
        tenantId: plan.group.tenantId,
        checksum: plan.group.checksum,
        bytes: plan.group.bytes,
        detectedMime: plan.group.detectedMime,
        storageKey: plan.canonicalKey,
      });
      contentId = inserted.id;
    } else {
      throw new Error('Content identity exists with a different MIME.');
    }
    if (!contentId) {
      throw new Error('Could not resolve the content row for collapse.');
    }

    const canonicalVariants = await sql.all<VariantRow>(
      `SELECT id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes,
              checksum, width, height, duration_ms, status, metadata_json, content_version_id
       FROM variants WHERE file_id = ? AND status <> 'deleted'`,
      [plan.canonicalFileId],
    );

    const linkFile = async (fileId: string) => {
      const row = await sql.get<{
        content_id: string | null;
        original_object_key: string | null;
      }>(`SELECT content_id, original_object_key FROM files WHERE id = ?`, [
        fileId,
      ]);
      const sameKey =
        (plan.canonicalKey === null && row?.original_object_key === null) ||
        row?.original_object_key === plan.canonicalKey;
      if (row?.content_id === contentId && sameKey) return false;
      const hadContent = row?.content_id;
      await sql.run(
        `UPDATE files SET content_id = ?, original_object_key = ?, updated_at = ?
         WHERE id = ?`,
        [contentId, plan.canonicalKey, nowIso(), fileId],
      );
      if (hadContent !== contentId) await attachContent(sql, contentId);
      return true;
    };

    if (await linkFile(plan.canonicalFileId)) {
      // canonical row linked to content when it was not already
    }

    for (const item of plan.repoint) {
      const before = await sql.get<{ original_object_key: string | null }>(
        `SELECT original_object_key FROM files WHERE id = ?`,
        [item.fileId],
      );
      if (await linkFile(item.fileId)) filesRepointed += 1;

      const dupVariants = await sql.all<VariantRow>(
        `SELECT id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes,
                checksum, width, height, duration_ms, status, metadata_json, content_version_id
         FROM variants WHERE file_id = ? AND status <> 'deleted'`,
        [item.fileId],
      );
      for (const dup of dupVariants) {
        const match = canonicalVariants.find(
          (canonical) =>
            canonical.name === dup.name &&
            canonical.recipe_id === dup.recipe_id &&
            canonical.recipe_version === dup.recipe_version,
        );
        if (!match) continue;
        const contentVersionId = await ensureContentVersion(
          sql,
          contentId,
          plan.group.tenantId,
          match,
        );
        await sql.run(
          `UPDATE variants SET storage_key = ?, content_version_id = ?
           WHERE id = ?`,
          [match.storage_key, contentVersionId, dup.id],
        );
      }

      deletes.push({
        tenantId: plan.group.tenantId,
        fileId: item.fileId,
        oldOriginalKey: before?.original_object_key ?? item.oldOriginalKey,
        contentId,
      });
    }

    for (const canonical of canonicalVariants) {
      await ensureContentVersion(
        sql,
        contentId,
        plan.group.tenantId,
        canonical,
      );
    }
  });

  let objectsDeleted = 0;
  let bytesDeleted = 0;
  for (const item of deletes) {
    const freed = await deleteExclusiveFileObjects(sql, storage, {
      tenantId: item.tenantId,
      fileId: item.fileId,
      originalKey: item.oldOriginalKey,
      contentId: item.contentId,
    });
    bytesDeleted += freed.bytesFreed;
    objectsDeleted += item.oldOriginalKey ? 1 : 0;
  }

  return { filesRepointed, objectsDeleted, bytesDeleted };
}

export async function runDedupBackfill(
  config: ResolvedConfig,
  input: {
    tenantId?: string;
    dryRun?: boolean;
    collapse?: boolean;
    onSummary?: (summary: string) => void;
  } = {},
): Promise<DedupBackfillReport> {
  const dryRun = input.dryRun === true;
  const collapse = input.collapse === true;
  const report: DedupBackfillReport = {
    ok: true,
    dryRun,
    collapse,
    contentsRegistered: 0,
    filesLinked: 0,
    groupsCollapsed: 0,
    filesRepointed: 0,
    objectsDeleted: 0,
    bytesDeleted: 0,
    errors: [],
    ...(input.tenantId ? { tenantId: input.tenantId } : {}),
  };

  const sql = await openBackend(config);
  const storage = await openStorage(config.storage);
  try {
    await registerPass(sql, input.tenantId, dryRun, report);

    if (!collapse) return report;

    const groups = await aggregateDuplicateGroups(sql, input.tenantId);
    const plans: CollapsePlan[] = [];
    let summaryObjects = 0;
    let summaryBytes = 0;
    for (const key of groups.keys()) {
      const planned = await planCollapseGroup(sql, storage, parseGroupKey(key));
      if (!planned) continue;
      if ('error' in planned) {
        report.errors.push({
          message: planned.error,
          fileIds: planned.fileIds,
        });
        continue;
      }
      plans.push(planned);
      summaryObjects += planned.objectsToDelete;
      summaryBytes += planned.bytesToDelete;
    }

    const summary = [
      `Dedup collapse summary: ${plans.length} group(s), ${summaryObjects} object(s), ${summaryBytes} byte(s).`,
      dryRun
        ? 'Dry run: no changes were written.'
        : 'Proceeding with collapse because --collapse was set.',
    ].join('\n');
    input.onSummary?.(summary);

    for (const plan of plans) {
      const result = await applyCollapseGroup(sql, storage, plan, dryRun);
      if (result.filesRepointed > 0 || dryRun) {
        report.groupsCollapsed += 1;
      }
      report.filesRepointed += result.filesRepointed;
      report.objectsDeleted += result.objectsDeleted;
      report.bytesDeleted += result.bytesDeleted;
    }
    return report;
  } finally {
    await storage.close?.();
    await sql.close();
  }
}

export interface DedupDoctorData {
  mode: string;
  scope: string;
  instantUpload: boolean;
  discloseToUploader: boolean;
  reuseDescriptions: boolean;
  contentIdCoverage: number;
}

export async function collectDedupDoctorData(
  config: ResolvedConfig,
  deep: boolean,
): Promise<{
  settings: DedupDoctorData;
  refcountMismatchIds: string[];
  orphanContentIds: string[];
  zeroRefActiveIds: string[];
}> {
  const sql = await openBackend(config);
  try {
    const total = await sql.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM files WHERE ${NOT_TOMBSTONE_PREDICATE}`,
    );
    const withContent = await sql.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM files
       WHERE ${NOT_TOMBSTONE_PREDICATE} AND content_id IS NOT NULL`,
    );
    const totalN = Number(total?.n ?? 0);
    const withN = Number(withContent?.n ?? 0);
    const coverage = totalN === 0 ? 1 : withN / totalN;

    const sampleLimit = deep ? undefined : SAMPLE_REFCOUNT;
    const contents = await sql.all<{
      id: string;
      ref_count: number;
      storage_key: string | null;
      purge_state: string;
    }>(
      sampleLimit === undefined
        ? `SELECT id, ref_count, storage_key, purge_state FROM filevora_contents ORDER BY id ASC`
        : `SELECT id, ref_count, storage_key, purge_state FROM filevora_contents ORDER BY id ASC LIMIT ?`,
      sampleLimit === undefined ? [] : [sampleLimit],
    );

    const refcountMismatchIds: string[] = [];
    const orphanContentIds: string[] = [];
    const zeroRefActiveIds: string[] = [];

    for (const row of contents) {
      const actual = await sql.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM files
         WHERE content_id = ? AND ${NOT_TOMBSTONE_PREDICATE}`,
        [row.id],
      );
      const count = Number(actual?.n ?? 0);
      const ref = Number(row.ref_count);
      if (count !== ref) refcountMismatchIds.push(row.id);
      if (
        ref === 0 &&
        row.purge_state === 'active' &&
        row.storage_key !== null &&
        row.storage_key !== ''
      ) {
        zeroRefActiveIds.push(row.id);
      }
      if (ref === 0 && row.purge_state === 'active') {
        orphanContentIds.push(row.id);
      }
    }

    return {
      settings: {
        mode: config.dedup.mode,
        scope: config.dedup.scope,
        instantUpload: config.dedup.instantUpload,
        discloseToUploader: config.dedup.discloseToUploader,
        reuseDescriptions: config.dedup.reuseDescriptions,
        contentIdCoverage: coverage,
      },
      refcountMismatchIds,
      orphanContentIds,
      zeroRefActiveIds,
    };
  } finally {
    await sql.close();
  }
}
