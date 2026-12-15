import { nowIso } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import { redactString, redactValue } from '../redact.js';
import type { JobRecordState, JobSummary } from '../types/index.js';

export const JOB_RECORD_STATES = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'lost',
] as const satisfies readonly JobRecordState[];

/** BullMQ job types that are not tenant job history. */
export const SYSTEM_JOB_TYPES = new Set(['retention']);

/** Job types whose outcome is the file's `processing_state`. */
export const FILE_STATE_JOB_TYPES = new Set([
  'preset',
  'recipe',
  'transform',
  'pdf.merge',
  'pdf.split',
  'test.hold',
  // @experimental HLS output (ADR 0030).
  'hls',
]);

const ERROR_MESSAGE_MAX = 500;

export interface JobRow {
  id: string;
  tenant_id: string;
  file_id: string;
  type: string;
  state: string;
  attempts: number;
  max_attempts: number;
  error_code: string | null;
  error_message: string | null;
  queued_at: string;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
  retry_of: string | null;
  requested_by: string;
  descriptor_json: string;
}

export interface InsertJobInput {
  id: string;
  tenantId: string;
  fileId: string;
  type: string;
  maxAttempts: number;
  requestedBy?: string;
  retryOf?: string | null;
  descriptor?: Record<string, unknown>;
  queuedAt?: string;
}

/** Strip secrets from a job payload before storing a retry descriptor. */
export function safeJobDescriptor(
  type: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const redacted = redactValue(payload) as Record<string, unknown>;
  const out: Record<string, unknown> = { type, ...redacted };
  delete out.secret;
  delete out.body;
  // Keep eventId for webhook retries driven from the outbox.
  if (type === 'webhook') {
    return {
      type,
      ...(typeof redacted.event === 'string' ? { event: redacted.event } : {}),
      ...(typeof redacted.eventId === 'string'
        ? { eventId: redacted.eventId }
        : {}),
      ...(typeof redacted.url === 'string' ? { url: '[redacted]' } : {}),
    };
  }
  if (type === 'bulk') {
    return {
      type: 'bulk',
      ...(typeof redacted.bulkId === 'string'
        ? { bulkId: redacted.bulkId }
        : {}),
      ...(typeof redacted.principal === 'object' && redacted.principal
        ? {
            principal: {
              ...(typeof (redacted.principal as { id?: unknown }).id ===
              'string'
                ? { id: (redacted.principal as { id: string }).id }
                : {}),
              ...(typeof (redacted.principal as { tenantId?: unknown })
                .tenantId === 'string'
                ? {
                    tenantId: (redacted.principal as { tenantId: string })
                      .tenantId,
                  }
                : {}),
            },
          }
        : {}),
    };
  }
  if (type === 'archive') {
    return {
      type: 'archive',
      ...(typeof redacted.archiveId === 'string'
        ? { archiveId: redacted.archiveId }
        : {}),
      ...(typeof redacted.principal === 'object' && redacted.principal
        ? {
            principal: {
              ...(typeof (redacted.principal as { id?: unknown }).id ===
              'string'
                ? { id: (redacted.principal as { id: string }).id }
                : {}),
              ...(typeof (redacted.principal as { tenantId?: unknown })
                .tenantId === 'string'
                ? {
                    tenantId: (redacted.principal as { tenantId: string })
                      .tenantId,
                  }
                : {}),
            },
          }
        : {}),
    };
  }
  return out;
}

export function projectJobRow(row: JobRow): JobSummary {
  const state = normalizeJobState(row.state);
  return {
    id: row.id,
    fileId: row.file_id,
    tenantId: row.tenant_id,
    type: row.type,
    state,
    attempts: Number(row.attempts) || 0,
    maxAttempts: Number(row.max_attempts) || 1,
    errorCode: row.error_code,
    errorMessage: row.error_message
      ? redactString(row.error_message).slice(0, ERROR_MESSAGE_MAX)
      : null,
    retryOf: row.retry_of,
    requestedBy: row.requested_by || 'system',
    queuedAt: row.queued_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at,
    schemaVersion: 1,
    createdAt: row.queued_at,
    runAfter: row.queued_at,
    result: null,
  };
}

export function normalizeJobState(raw: string): JobRecordState {
  if (raw === 'processing' || raw === 'retrying') return 'running';
  if (raw === 'dead') return 'failed';
  if ((JOB_RECORD_STATES as readonly string[]).includes(raw)) {
    return raw as JobRecordState;
  }
  return 'queued';
}

export function capErrorMessage(
  message: string | null | undefined,
): string | null {
  if (!message) return null;
  return redactString(message).slice(0, ERROR_MESSAGE_MAX);
}

/**
 * Insert a job row. Ignores duplicate primary keys (idempotent enqueue).
 * Never throws for system job types (no-op). DB errors are swallowed by callers
 * that prefer not to fail the enqueue path.
 */
export async function insertJobRow(
  sql: Sql,
  input: InsertJobInput,
): Promise<void> {
  if (SYSTEM_JOB_TYPES.has(input.type)) return;
  const now = input.queuedAt ?? nowIso();
  const descriptor = JSON.stringify(input.descriptor ?? { type: input.type });
  try {
    await sql.run(
      `INSERT INTO filevora_jobs
        (id, tenant_id, file_id, type, state, attempts, max_attempts,
         queued_at, updated_at, retry_of, requested_by, descriptor_json)
       VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?)`,
      [
        input.id,
        input.tenantId,
        input.fileId,
        input.type,
        input.maxAttempts,
        now,
        now,
        input.retryOf ?? null,
        input.requestedBy ?? 'system',
        descriptor,
      ],
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/unique|duplicate|PRIMARY/i.test(message)) return;
    throw error;
  }
}

export async function updateJobRow(
  sql: Sql,
  id: string,
  patch: {
    state?: JobRecordState;
    attempts?: number;
    errorCode?: string | null;
    errorMessage?: string | null;
    startedAt?: string | null;
    finishedAt?: string | null;
  },
): Promise<void> {
  const current = await sql.get<JobRow>(
    'SELECT * FROM filevora_jobs WHERE id = ?',
    [id],
  );
  if (!current) return;
  const now = nowIso();
  const state = patch.state ?? normalizeJobState(current.state);
  const finished =
    patch.finishedAt !== undefined
      ? patch.finishedAt
      : state === 'succeeded' ||
          state === 'failed' ||
          state === 'cancelled' ||
          state === 'lost'
        ? (current.finished_at ?? now)
        : current.finished_at;
  const started =
    patch.startedAt !== undefined
      ? patch.startedAt
      : state === 'running' && !current.started_at
        ? now
        : current.started_at;
  await sql.run(
    `UPDATE filevora_jobs SET
      state = ?,
      attempts = ?,
      error_code = ?,
      error_message = ?,
      started_at = ?,
      finished_at = ?,
      updated_at = ?
     WHERE id = ?`,
    [
      state,
      patch.attempts ?? current.attempts,
      patch.errorCode !== undefined ? patch.errorCode : current.error_code,
      patch.errorMessage !== undefined
        ? capErrorMessage(patch.errorMessage)
        : current.error_message,
      started,
      finished,
      now,
      id,
    ],
  );
}

/** Best-effort job-row update; never throws (worker must not crash). */
export async function touchJobRow(
  sql: Sql,
  id: string,
  patch: Parameters<typeof updateJobRow>[2],
): Promise<void> {
  try {
    await updateJobRow(sql, id, patch);
  } catch {
    // Reconciliation repairs stale rows.
  }
}

/**
 * Update a job row only while it is still `queued` or `running`, so a caller
 * cannot overwrite a terminal state another writer already committed.
 */
export async function finishActiveJobRow(
  sql: Sql,
  id: string,
  patch: Parameters<typeof updateJobRow>[2],
): Promise<void> {
  try {
    const row = await sql.get<{ state: string }>(
      'SELECT state FROM filevora_jobs WHERE id = ?',
      [id],
    );
    if (!row || (row.state !== 'queued' && row.state !== 'running')) return;
    await updateJobRow(sql, id, patch);
  } catch {
    // Reconciliation repairs stale rows.
  }
}

export async function getJobRow(
  sql: Sql,
  id: string,
  tenantId?: string,
): Promise<JobRow | undefined> {
  if (tenantId) {
    return sql.get<JobRow>(
      'SELECT * FROM filevora_jobs WHERE id = ? AND tenant_id = ?',
      [id, tenantId],
    );
  }
  return sql.get<JobRow>('SELECT * FROM filevora_jobs WHERE id = ?', [id]);
}

export interface ListJobsFilter {
  tenantId: string;
  state?: JobRecordState | JobRecordState[];
  type?: string;
  fileId?: string;
  since?: string;
  limit?: number;
  cursor?: string;
}

export async function listJobRows(
  sql: Sql,
  filter: ListJobsFilter,
): Promise<{ items: JobSummary[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
  const params: unknown[] = [filter.tenantId];
  const clauses = ['tenant_id = ?'];
  if (filter.fileId) {
    clauses.push('file_id = ?');
    params.push(filter.fileId);
  }
  if (filter.type) {
    clauses.push('type = ?');
    params.push(filter.type);
  }
  if (filter.state) {
    const states = Array.isArray(filter.state) ? filter.state : [filter.state];
    clauses.push(`state IN (${states.map(() => '?').join(', ')})`);
    params.push(...states);
  }
  if (filter.since) {
    clauses.push('queued_at >= ?');
    params.push(filter.since);
  }
  if (filter.cursor) {
    const decoded = decodeJobCursor(filter.cursor);
    if (decoded) {
      clauses.push('(queued_at < ? OR (queued_at = ? AND id < ?))');
      params.push(decoded.queuedAt, decoded.queuedAt, decoded.id);
    }
  }
  params.push(limit + 1);
  const rows = await sql.all<JobRow>(
    `SELECT * FROM filevora_jobs
     WHERE ${clauses.join(' AND ')}
     ORDER BY queued_at DESC, id DESC
     LIMIT ?`,
    params,
  );
  const page = rows.slice(0, limit);
  const items = page.map(projectJobRow);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > limit && last
      ? encodeJobCursor(last.queued_at, last.id)
      : null;
  return { items, nextCursor };
}

export function encodeJobCursor(queuedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ queuedAt, id }), 'utf8').toString(
    'base64url',
  );
}

export function decodeJobCursor(
  cursor: string,
): { queuedAt: string; id: string } | null {
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    ) as { queuedAt?: unknown; id?: unknown };
    if (
      typeof parsed.queuedAt === 'string' &&
      typeof parsed.id === 'string' &&
      parsed.queuedAt &&
      parsed.id
    ) {
      return { queuedAt: parsed.queuedAt, id: parsed.id };
    }
  } catch {
    return null;
  }
  return null;
}
