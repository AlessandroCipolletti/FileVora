import { nowIso } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import type {
  UsageByType,
  UsageQuotaBlock,
  UsageReport,
  UsageTypeBucket,
} from '../types/index.js';
import {
  ASSET_TYPES,
  type AssetType,
  parseListQuery,
  storedFilterWhere,
  typeSql,
} from './list-query.js';
import {
  LIVE_FILE_PREDICATE,
  NOT_TOMBSTONE_PREDICATE,
  TRASHED_FILE_PREDICATE,
} from './live-file.js';
import { type ResolvedQuota, sumCountedBytes } from './quota.js';

export interface ComputeUsageInput {
  tenantId: string;
  ownerId?: string;
  resolved: ResolvedQuota;
}

function emptyBucket(): UsageTypeBucket {
  return { files: 0, bytes: 0 };
}

function quotaBlock(
  limitBytes: number | null,
  source: ResolvedQuota['tenantSource'],
  usedBytes: number,
): UsageQuotaBlock {
  const remaining =
    limitBytes === null ? null : Math.max(0, limitBytes - usedBytes);
  const usedRatio =
    limitBytes === null || limitBytes <= 0
      ? null
      : Math.min(1, usedBytes / limitBytes);
  return {
    limitBytes,
    usedBytes,
    remainingBytes: remaining,
    usedRatio,
    counts: 'originals',
    source,
  };
}

/** Verified originals only (same row set as `storage.originalBytes`). */
function verifiedOriginalClauses(
  tenantId: string,
  ownerId?: string,
): { where: string[]; params: unknown[] } {
  const where = [
    'tenant_id = ?',
    NOT_TOMBSTONE_PREDICATE,
    `upload_state = 'verified'`,
  ];
  const params: unknown[] = [tenantId];
  if (ownerId) {
    where.push('owner_id = ?');
    params.push(ownerId);
  }
  return { where, params };
}

/**
 * Distinct `filevora_contents.bytes` referenced by verified originals, plus
 * `files.bytes` where `content_id` is null — each content row counted once.
 */
async function sumPhysicalOriginalBytes(
  sql: Sql,
  tenantId: string,
  ownerId?: string,
): Promise<number> {
  const { where, params } = verifiedOriginalClauses(tenantId, ownerId);
  const predicate = where.join(' AND ');
  const nullRow = await sql.get<{ bytes: number }>(
    `SELECT COALESCE(SUM(bytes), 0) AS bytes FROM files
     WHERE ${predicate} AND content_id IS NULL`,
    params,
  );
  const contentRow = await sql.get<{ bytes: number }>(
    `SELECT COALESCE(SUM(c.bytes), 0) AS bytes
     FROM filevora_contents c
     INNER JOIN (
       SELECT DISTINCT content_id AS id FROM files
       WHERE ${predicate} AND content_id IS NOT NULL
     ) refs ON refs.id = c.id`,
    params,
  );
  return Number(nullRow?.bytes ?? 0) + Number(contentRow?.bytes ?? 0);
}

async function sumBytes(
  sql: Sql,
  where: string[],
  params: unknown[],
): Promise<{ files: number; bytes: number }> {
  // Alias must not be `files` — host-sql rewrites `\bfiles\b` → `filevora_assets`.
  const row = await sql.get<{ file_count: number; bytes: number }>(
    `SELECT COUNT(*) AS file_count, COALESCE(SUM(bytes), 0) AS bytes
     FROM files WHERE ${where.join(' AND ')}`,
    params,
  );
  return {
    files: Number(row?.file_count ?? 0),
    bytes: Number(row?.bytes ?? 0),
  };
}

async function typeBucket(
  sql: Sql,
  tenantId: string,
  type: AssetType,
  ownerId?: string,
): Promise<UsageTypeBucket> {
  const parsed = parseListQuery(
    { type, limit: 1 },
    { descriptions: { apiKey: '' } },
  );
  const { where, params } = storedFilterWhere(parsed, tenantId);
  if (ownerId) {
    where.push('owner_id = ?');
    params.push(ownerId);
  }
  return sumBytes(sql, where, params);
}

/**
 * Verified live files that match none of the list `type` predicates.
 * Same base filters as `GET /files` (exclude trash, verified, not hidden).
 */
async function otherBucket(
  sql: Sql,
  tenantId: string,
  ownerId?: string,
): Promise<UsageTypeBucket> {
  const where = [
    'tenant_id = ?',
    LIVE_FILE_PREDICATE,
    `upload_state = 'verified'`,
    '(library_hidden IS NULL OR library_hidden = 0)',
  ];
  const params: unknown[] = [tenantId];
  if (ownerId) {
    where.push('owner_id = ?');
    params.push(ownerId);
  }
  for (const type of ASSET_TYPES) {
    where.push(`NOT (${typeSql(type, params)})`);
  }
  return sumBytes(sql, where, params);
}

/**
 * Aggregate usage from the database. Never reads the Redis usage cache —
 * enforcement and fresh reports always hit SQL.
 */
export async function computeUsageReport(
  sql: Sql,
  input: ComputeUsageInput,
): Promise<UsageReport> {
  const ownerFilter = input.ownerId
    ? { ownerId: input.ownerId }
    : ({} as { ownerId?: string });

  const usedBytes = await sumCountedBytes(sql, {
    tenantId: input.tenantId,
    ...ownerFilter,
  });

  const pendingClauses = [
    'tenant_id = ?',
    NOT_TOMBSTONE_PREDICATE,
    `upload_state <> 'verified'`,
    `upload_state <> 'aborted'`,
    `upload_state <> 'expired'`,
  ];
  const pendingParams: unknown[] = [input.tenantId];
  if (input.ownerId) {
    pendingClauses.push('owner_id = ?');
    pendingParams.push(input.ownerId);
  }
  const pending = await sumBytes(sql, pendingClauses, pendingParams);

  const originalClauses = [
    'tenant_id = ?',
    NOT_TOMBSTONE_PREDICATE,
    `upload_state = 'verified'`,
  ];
  const originalParams: unknown[] = [input.tenantId];
  if (input.ownerId) {
    originalClauses.push('owner_id = ?');
    originalParams.push(input.ownerId);
  }
  const originals = await sumBytes(sql, originalClauses, originalParams);

  const fileCountClauses = ['tenant_id = ?', NOT_TOMBSTONE_PREDICATE];
  const fileCountParams: unknown[] = [input.tenantId];
  if (input.ownerId) {
    fileCountClauses.push('owner_id = ?');
    fileCountParams.push(input.ownerId);
  }
  const fileCount = await sumBytes(sql, fileCountClauses, fileCountParams);

  const trashClauses = ['tenant_id = ?', TRASHED_FILE_PREDICATE];
  const trashParams: unknown[] = [input.tenantId];
  if (input.ownerId) {
    trashClauses.push('owner_id = ?');
    trashParams.push(input.ownerId);
  }
  const trash = await sumBytes(sql, trashClauses, trashParams);

  const versionClauses = [
    `f.tenant_id = ?`,
    `f.deleted_at IS NULL`,
    `v.status <> 'deleted'`,
  ];
  const versionParams: unknown[] = [input.tenantId];
  if (input.ownerId) {
    versionClauses.push('f.owner_id = ?');
    versionParams.push(input.ownerId);
  }
  const versionRow = await sql.get<{ bytes: number }>(
    `SELECT COALESCE(SUM(v.bytes), 0) AS bytes
     FROM variants v
     INNER JOIN files f ON f.id = v.file_id
     WHERE ${versionClauses.join(' AND ')}`,
    versionParams,
  );
  const versionBytes = Number(versionRow?.bytes ?? 0);

  const byType: UsageByType = {
    image: emptyBucket(),
    video: emptyBucket(),
    audio: emptyBucket(),
    document: emptyBucket(),
    text: emptyBucket(),
  };
  for (const type of ASSET_TYPES) {
    byType[type] = await typeBucket(sql, input.tenantId, type, input.ownerId);
  }
  const other = await otherBucket(sql, input.tenantId, input.ownerId);
  if (other.files > 0) byType.other = other;

  const quota = quotaBlock(
    input.resolved.tenantLimitBytes,
    input.resolved.tenantSource,
    usedBytes,
  );

  const owner =
    input.ownerId && input.resolved.ownerSource !== 'none'
      ? quotaBlock(
          input.resolved.ownerLimitBytes,
          input.resolved.ownerSource,
          usedBytes,
        )
      : null;

  const originalBytes = originals.bytes;
  const pendingBytes = pending.bytes;
  const physicalOriginalBytes = await sumPhysicalOriginalBytes(
    sql,
    input.tenantId,
    input.ownerId,
  );
  const dedupSavedBytes = Math.max(0, originalBytes - physicalOriginalBytes);

  return {
    schemaVersion: 1,
    tenantId: input.tenantId,
    ownerId: input.ownerId ?? null,
    generatedAt: nowIso(),
    cached: false,
    quota,
    owner,
    files: { count: fileCount.files },
    byType,
    storage: {
      originalBytes,
      physicalOriginalBytes,
      dedupSavedBytes,
      versionBytes,
      pendingBytes,
      totalBytes: originalBytes + versionBytes + pendingBytes,
    },
    trash: { files: trash.files, bytes: trash.bytes },
  };
}

/** Distinct tenant ids that have at least one non-tombstone file, paginated. */
export async function listUsageTenantIds(
  sql: Sql,
  opts: { limit: number; after?: string } = { limit: 100 },
): Promise<{ tenantIds: string[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(1, Math.floor(opts.limit)), 500);
  const params: unknown[] = [];
  let where = NOT_TOMBSTONE_PREDICATE;
  if (opts.after) {
    where += ' AND tenant_id > ?';
    params.push(opts.after);
  }
  const rows = await sql.all<{ tenant_id: string }>(
    `SELECT DISTINCT tenant_id FROM files
     WHERE ${where}
     ORDER BY tenant_id ASC
     LIMIT ?`,
    [...params, limit + 1],
  );
  const page = rows.slice(0, limit).map((row) => row.tenant_id);
  const next = rows.length > limit ? (page[page.length - 1] ?? null) : null;
  return { tenantIds: page, nextCursor: next };
}
