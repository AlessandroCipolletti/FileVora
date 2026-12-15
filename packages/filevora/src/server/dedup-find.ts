/**
 * Duplicate discovery (ADR 0039 step 05). Works when dedup.mode is off.
 */
import { fail } from '../errors/error.js';
import type { Sql } from '../metadata/sqlite.js';
import type { DuplicateReportGroup } from '../types/index.js';
import { canReadFile } from './dedup.js';
import { LIVE_FILE_PREDICATE } from './live-file.js';
import type { RequestContext } from './request-context.js';

const SHA256_HEX = /^[a-f0-9]{64}$/;

export function parseChecksumFilter(
  value: string | undefined,
): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!SHA256_HEX.test(trimmed)) {
    throw fail('LIST_QUERY_INVALID', {
      message: 'checksum must be a 64-character SHA-256 hex digest.',
    });
  }
  return trimmed.toLowerCase();
}

export interface DuplicateReportQuery {
  ownerId?: string;
  limit: number;
  cursor: { checksum: string; bytes: number } | null;
}

const DEFAULT_REPORT_LIMIT = 20;
const MAX_REPORT_LIMIT = 100;

export function parseDuplicateReportQuery(input: {
  ownerId?: string;
  limit?: number;
  cursor?: string;
}): DuplicateReportQuery {
  const limit = input.limit ?? DEFAULT_REPORT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_REPORT_LIMIT) {
    throw fail('LIST_QUERY_INVALID', {
      message: 'limit must be an integer from 1 to 100.',
    });
  }
  return {
    ...(input.ownerId ? { ownerId: input.ownerId } : {}),
    limit,
    cursor: input.cursor ? decodeReportCursor(input.cursor) : null,
  };
}

export function encodeReportCursor(checksum: string, bytes: number): string {
  return Buffer.from(`${checksum}\n${bytes}`).toString('base64url');
}

function decodeReportCursor(cursor: string): {
  checksum: string;
  bytes: number;
} {
  const raw = Buffer.from(cursor, 'base64url').toString('utf8');
  const splitAt = raw.indexOf('\n');
  if (splitAt <= 0) {
    throw fail('LIST_QUERY_INVALID', {
      message: 'cursor is not a pagination cursor from this report.',
    });
  }
  const checksum = raw.slice(0, splitAt);
  const bytes = Number(raw.slice(splitAt + 1));
  if (!SHA256_HEX.test(checksum) || !Number.isInteger(bytes) || bytes < 0) {
    throw fail('LIST_QUERY_INVALID', {
      message: 'cursor is not a pagination cursor from this report.',
    });
  }
  return { checksum: checksum.toLowerCase(), bytes };
}

interface GroupRow {
  checksum: string;
  bytes: number;
  detected_mime: string | null;
  file_count: number;
}

export async function queryDuplicateGroups(
  sql: Sql,
  tenantId: string,
  query: DuplicateReportQuery,
): Promise<{ groups: DuplicateReportGroup[]; nextCursor: string | null }> {
  const where = [
    'tenant_id = ?',
    LIVE_FILE_PREDICATE,
    "upload_state = 'verified'",
    'checksum IS NOT NULL',
  ];
  const params: unknown[] = [tenantId];
  if (query.ownerId) {
    where.push('owner_id = ?');
    params.push(query.ownerId);
  }
  const groupSql = `SELECT checksum, bytes, detected_mime, COUNT(*) AS file_count
     FROM files
     WHERE ${where.join(' AND ')}
     GROUP BY checksum, bytes, detected_mime
     HAVING COUNT(*) >= 2`;
  const outerWhere: string[] = [];
  if (query.cursor) {
    outerWhere.push('(checksum > ? OR (checksum = ? AND bytes > ?))');
    params.push(
      query.cursor.checksum,
      query.cursor.checksum,
      query.cursor.bytes,
    );
  }
  params.push(query.limit + 1);
  const rows = await sql.all<GroupRow>(
    outerWhere.length > 0
      ? `SELECT * FROM (${groupSql}) AS g
         WHERE ${outerWhere.join(' AND ')}
         ORDER BY checksum ASC, bytes ASC
         LIMIT ?`
      : `${groupSql}
         ORDER BY checksum ASC, bytes ASC
         LIMIT ?`,
    params,
  );
  const page = rows.slice(0, query.limit);
  const groups: DuplicateReportGroup[] = [];
  for (const row of page) {
    const mime = row.detected_mime ?? '';
    const fileCount = Number(row.file_count);
    const bytes = Number(row.bytes);
    groups.push({
      checksum: row.checksum,
      bytes,
      detectedMime: mime,
      fileCount,
      logicalBytes: fileCount * bytes,
      savedBytes: fileCount * bytes - bytes,
      fileIds: [],
    });
  }
  const last = page[page.length - 1];
  const next =
    rows.length > query.limit && last
      ? encodeReportCursor(last.checksum, Number(last.bytes))
      : null;
  return { groups, nextCursor: next };
}

export async function listGroupFileRows(
  sql: Sql,
  tenantId: string,
  group: { checksum: string; bytes: number; detectedMime: string },
  ownerId?: string,
): Promise<Array<{ id: string; owner_id: string }>> {
  const where = [
    'tenant_id = ?',
    LIVE_FILE_PREDICATE,
    "upload_state = 'verified'",
    'checksum = ?',
    'bytes = ?',
    'detected_mime = ?',
  ];
  const params: unknown[] = [
    tenantId,
    group.checksum,
    group.bytes,
    group.detectedMime,
  ];
  if (ownerId) {
    where.push('owner_id = ?');
    params.push(ownerId);
  }
  return sql.all<{ id: string; owner_id: string }>(
    `SELECT id, owner_id FROM files WHERE ${where.join(' AND ')} ORDER BY created_at ASC, id ASC`,
    params,
  );
}

export async function findLiveDuplicateRows(
  sql: Sql,
  input: {
    tenantId: string;
    excludeFileId: string;
    checksum: string;
    bytes: number;
    detectedMime: string;
  },
): Promise<Array<{ id: string; owner_id: string }>> {
  return sql.all<{ id: string; owner_id: string }>(
    `SELECT id, owner_id FROM files
     WHERE tenant_id = ? AND ${LIVE_FILE_PREDICATE}
       AND upload_state = 'verified' AND checksum = ? AND bytes = ? AND detected_mime = ?
       AND id <> ?
     ORDER BY created_at ASC, id ASC`,
    [
      input.tenantId,
      input.checksum,
      input.bytes,
      input.detectedMime,
      input.excludeFileId,
    ],
  );
}

export async function filterReadableFileIds(
  ctx: RequestContext,
  rows: Array<{ id: string; owner_id: string }>,
): Promise<string[]> {
  const ids: string[] = [];
  for (const row of rows) {
    if (await canReadFile(ctx, row.id, row.owner_id, ctx.authorize)) {
      ids.push(row.id);
    }
  }
  return ids;
}
