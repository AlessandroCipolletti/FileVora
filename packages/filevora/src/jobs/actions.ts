import { createId, nowIso } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import { fail } from '../errors/error.js';
import type {
  JobRecordState,
  JobSummary,
  RetryReport,
} from '../types/index.js';
import { getJobRow, listJobRows, projectJobRow, type JobRow } from './store.js';

const RETRYABLE: ReadonlySet<JobRecordState> = new Set([
  'failed',
  'cancelled',
  'lost',
]);

const ACTIVE: ReadonlySet<string> = new Set(['queued', 'running']);

export async function assertJobRetryable(
  sql: Sql,
  jobId: string,
  tenantId: string,
): Promise<JobRow> {
  const row = await getJobRow(sql, jobId, tenantId);
  if (!row) throw fail('NOT_FOUND', { message: 'Job not found.' });
  const state = row.state as JobRecordState;
  if (!RETRYABLE.has(state)) {
    throw fail('JOB_NOT_RETRYABLE', {
      message: `Job state ${state} is not retryable.`,
    });
  }
  const file = await sql.get<{
    trashed_at: string | null;
    deleted_at: string | null;
  }>(
    'SELECT trashed_at, deleted_at FROM files WHERE id = ? AND tenant_id = ?',
    [row.file_id, tenantId],
  );
  if (!file || file.deleted_at) {
    throw fail('JOB_NOT_RETRYABLE', {
      message: 'The file was purged or is missing.',
    });
  }
  if (file.trashed_at) {
    throw fail('JOB_NOT_RETRYABLE', {
      message: 'The file is trashed. Restore it before retrying.',
    });
  }
  const newer = await sql.get<{ id: string }>(
    `SELECT id FROM filevora_jobs
     WHERE tenant_id = ? AND file_id = ? AND type = ?
       AND state = 'succeeded'
       AND queued_at > ?
     LIMIT 1`,
    [tenantId, row.file_id, row.type, row.queued_at],
  );
  if (newer) {
    throw fail('JOB_NOT_RETRYABLE', {
      message: 'A newer job of the same kind already succeeded for this file.',
    });
  }
  return row;
}

export function parseJobDescriptor(row: JobRow): Record<string, unknown> {
  try {
    const parsed = JSON.parse(row.descriptor_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  return { type: row.type, schemaVersion: 1 };
}

export interface RetryJobPlan {
  newId: string;
  fileId: string;
  tenantId: string;
  type: string;
  payload: Record<string, unknown>;
  maxAttempts: number;
  retryOf: string;
  requestedBy: string;
}

export function planRetryJob(row: JobRow, requestedBy: string): RetryJobPlan {
  const descriptor = parseJobDescriptor(row);
  const { type: _type, ...rest } = descriptor;
  const payload: Record<string, unknown> = {
    schemaVersion: 1,
    ...rest,
  };
  // Never rehydrate webhook secrets from a redacted descriptor.
  if (row.type === 'webhook') {
    throw fail('JOB_NOT_RETRYABLE', {
      message: 'Webhook delivery jobs cannot be retried via retryJob.',
    });
  }
  return {
    newId: createId('job'),
    fileId: row.file_id,
    tenantId: row.tenant_id,
    type: row.type,
    payload,
    maxAttempts: Math.max(1, Number(row.max_attempts) || 1),
    retryOf: row.id,
    requestedBy,
  };
}

export async function findActiveJobForFile(
  sql: Sql,
  tenantId: string,
  fileId: string,
  types?: string[],
): Promise<JobSummary | null> {
  const params: unknown[] = [tenantId, fileId, ...ACTIVE];
  let typeClause = '';
  if (types && types.length > 0) {
    typeClause = ` AND type IN (${types.map(() => '?').join(', ')})`;
    params.push(...types);
  }
  const row = await sql.get<JobRow>(
    `SELECT * FROM filevora_jobs
     WHERE tenant_id = ? AND file_id = ?
       AND state IN (?, ?)
       ${typeClause}
     ORDER BY queued_at DESC, id DESC
     LIMIT 1`,
    params,
  );
  return row ? projectJobRow(row) : null;
}

export interface BulkRetryFilter {
  tenantId: string;
  state?: JobRecordState | JobRecordState[];
  type?: string;
  errorCode?: string;
  since?: string;
  fileId?: string;
  limit?: number;
}

export async function planBulkRetry(
  sql: Sql,
  filter: BulkRetryFilter,
  opts: { dryRun?: boolean; limit?: number; requestedBy: string },
): Promise<{
  report: RetryReport;
  plans: RetryJobPlan[];
}> {
  const limit = Math.min(Math.max(opts.limit ?? filter.limit ?? 50, 1), 200);
  const states = filter.state
    ? Array.isArray(filter.state)
      ? filter.state
      : [filter.state]
    : (['failed', 'cancelled', 'lost'] as JobRecordState[]);
  const listed = await listJobRows(sql, {
    tenantId: filter.tenantId,
    state: states,
    ...(filter.type ? { type: filter.type } : {}),
    ...(filter.fileId ? { fileId: filter.fileId } : {}),
    ...(filter.since ? { since: filter.since } : {}),
    limit: limit * 2,
  });
  let matched = listed.items;
  if (filter.errorCode) {
    matched = matched.filter((j) => j.errorCode === filter.errorCode);
  }
  matched = matched.slice(0, limit);

  const plans: RetryJobPlan[] = [];
  const jobs: JobSummary[] = [];
  const errors: RetryReport['errors'] = [];
  let skipped = 0;

  for (const summary of matched) {
    try {
      const row = await assertJobRetryable(sql, summary.id, filter.tenantId);
      const plan = planRetryJob(row, opts.requestedBy);
      plans.push(plan);
      jobs.push({
        ...summary,
        id: plan.newId,
        state: 'queued',
        retryOf: row.id,
        requestedBy: opts.requestedBy,
        queuedAt: nowIso(),
        startedAt: null,
        finishedAt: null,
        updatedAt: nowIso(),
        attempts: 0,
        result: null,
      });
    } catch (error) {
      skipped += 1;
      const code =
        error && typeof error === 'object' && 'code' in error
          ? String((error as { code: unknown }).code)
          : 'JOB_NOT_RETRYABLE';
      const message =
        error instanceof Error ? error.message : 'Job could not be retried.';
      errors.push({ jobId: summary.id, code, message });
    }
  }

  return {
    report: {
      dryRun: opts.dryRun === true,
      matched: matched.length,
      retried: opts.dryRun ? 0 : plans.length,
      skipped,
      limit,
      jobs: opts.dryRun ? matched : jobs,
      errors,
    },
    plans: opts.dryRun ? [] : plans,
  };
}
