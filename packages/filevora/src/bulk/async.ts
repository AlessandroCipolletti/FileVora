import type { ResolvedConfig } from '../config/load.js';
import { fail } from '../errors/error.js';
import { createId, nowIso } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import type { RequestContext } from '../server/request-context.js';
import { telemetryFor } from '../telemetry/index.js';
import { recordBulkRunMetrics } from '../telemetry/bulk-archive.js';
import type { BulkItemResult, BulkResult, Principal } from '../types/index.js';
import {
  bulkAsyncChunkSize,
  bulkResumeCursor,
  parseBulkSelectionFileIds,
  runBulkSync,
  type BulkSyncHost,
  type BulkSyncPlan,
} from './engine.js';
import {
  bulkLifecycleSummary,
  emitBulkCompleted,
  emitBulkStarted,
} from './events.js';
import {
  getBulkRunRow,
  updateBulkRunProgress,
  updateBulkRunReport,
  bulkRunStateFromResult,
} from './store.js';

export const BULK_JOB_TYPE = 'bulk';

export interface BulkJobPayload {
  schemaVersion: 1;
  bulkId: string;
  deniedFileIds?: string[];
  principal: Principal;
}

export type RunBulkJobFn = (
  config: ResolvedConfig,
  sql: Sql,
  jobId: string | undefined,
  payload: BulkJobPayload,
) => Promise<Record<string, unknown>>;

function readDeniedFileIds(
  paramsJson: string,
): ReadonlySet<string> | undefined {
  try {
    const parsed = JSON.parse(paramsJson) as { _deniedFileIds?: unknown };
    if (!Array.isArray(parsed._deniedFileIds)) return undefined;
    return new Set(
      parsed._deniedFileIds.filter(
        (id): id is string => typeof id === 'string' && Boolean(id),
      ),
    );
  } catch {
    return undefined;
  }
}

function parseParams(paramsJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(paramsJson) as Record<string, unknown>;
    const copy = { ...parsed };
    delete copy._deniedFileIds;
    delete copy._bodyHash;
    delete copy.atomic;
    return copy;
  } catch {
    return {};
  }
}

function mergeItemSlots(
  fileIds: readonly string[],
  existing: BulkItemResult[],
): BulkItemResult[] {
  const byId = new Map(existing.map((row) => [row.fileId, row]));
  return fileIds.map((fileId) => byId.get(fileId) ?? { fileId, ok: false });
}

function summariseItems(items: BulkItemResult[]): {
  succeeded: number;
  failed: number;
  skipped: number;
} {
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;
  for (const item of items) {
    if (item.ok) {
      succeeded += 1;
      if (item.changed === false) skipped += 1;
    } else if (item.errorCode) {
      failed += 1;
    }
  }
  return { succeeded, failed, skipped };
}

function buildPartialResult(
  row: NonNullable<Awaited<ReturnType<typeof getBulkRunRow>>>,
  fileIds: readonly string[],
  items: BulkItemResult[],
  state: BulkResult['state'],
  startedAt: string,
  finishedAt?: string,
): BulkResult {
  const { succeeded, failed, skipped } = summariseItems(items);
  return {
    bulkId: row.id,
    operation: row.operation,
    mode: 'async',
    state,
    total: fileIds.length,
    succeeded,
    failed,
    skipped,
    items,
    startedAt,
    ...(finishedAt ? { finishedAt } : {}),
  };
}

async function jobCancelled(sql: Sql, jobId: string): Promise<boolean> {
  const row = await sql.get<{ state: string }>(
    'SELECT state FROM filevora_jobs WHERE id = ?',
    [jobId],
  );
  return row?.state === 'cancelled';
}

export async function executeBulkJob(
  files: BulkSyncHost,
  sql: Sql,
  config: ResolvedConfig,
  jobId: string | undefined,
  payload: BulkJobPayload,
): Promise<Record<string, unknown>> {
  const row = await getBulkRunRow(
    sql,
    payload.bulkId,
    payload.principal.tenantId,
  );
  if (!row) {
    throw fail('NOT_FOUND', { message: 'Bulk run not found.' });
  }
  const fileIds = parseBulkSelectionFileIds(row.selection_json);
  const denied =
    payload.deniedFileIds && payload.deniedFileIds.length > 0
      ? new Set(payload.deniedFileIds)
      : readDeniedFileIds(row.params_json);
  const params = parseParams(row.params_json);
  const startedAt = row.created_at;
  let items: BulkItemResult[] = [];
  if (row.report_json) {
    try {
      const prior = JSON.parse(row.report_json) as BulkResult;
      if (Array.isArray(prior.items)) items = prior.items;
    } catch {
      items = [];
    }
  }
  items = mergeItemSlots(fileIds, items);
  let cursor = bulkResumeCursor(fileIds, items);
  const chunkSize = bulkAsyncChunkSize(config);

  if (
    row.state === 'succeeded' ||
    row.state === 'failed' ||
    row.state === 'cancelled'
  ) {
    return { bulkId: row.id, state: row.state, done: true };
  }

  const wasPending = row.state === 'pending';
  await updateBulkRunProgress(sql, row.id, {
    state: 'running',
    ...(jobId ? { jobId } : {}),
  });
  if (wasPending) {
    await emitBulkStarted({
      sql,
      config,
      tenantId: payload.principal.tenantId,
      actor: payload.principal.id,
      bulkId: row.id,
      operation: row.operation,
      mode: 'async',
      total: fileIds.length,
      ...(jobId ? { jobId } : {}),
    });
  }

  const tel = telemetryFor(config);
  const bulkCtx: RequestContext = {
    principal: payload.principal,
    bulkId: row.id,
  };

  while (cursor < fileIds.length) {
    if (jobId && (await jobCancelled(sql, jobId))) {
      const cancelled = buildPartialResult(
        row,
        fileIds,
        items,
        'cancelled',
        startedAt,
        nowIso(),
      );
      await updateBulkRunReport(sql, row.id, {
        state: 'cancelled',
        reportJson: JSON.stringify(cancelled),
        finishedAt: cancelled.finishedAt ?? nowIso(),
      });
      await emitBulkCompleted({
        sql,
        config,
        tenantId: payload.principal.tenantId,
        actor: payload.principal.id,
        summary: bulkLifecycleSummary(cancelled),
      });
      const { touchJobRow } = await import('../jobs/store.js');
      if (jobId) await touchJobRow(sql, jobId, { state: 'cancelled' });
      return { bulkId: row.id, cancelled: true, processed: cursor };
    }

    const chunkIds = fileIds.slice(cursor, cursor + chunkSize);
    const plan: BulkSyncPlan = {
      bulkId: row.id,
      operation: row.operation,
      fileIds: chunkIds,
      params,
      atomic: false,
      startedAt,
      deniedFileIds: denied,
    };
    const chunkStarted = Date.now();
    const chunkResult = await tel.span(
      'filevora.bulk.chunk',
      {
        'filevora.bulk.operation': row.operation,
        'filevora.count': chunkIds.length,
        'filevora.tenant.id': payload.principal.tenantId,
      },
      async () => runBulkSync(files, bulkCtx, plan, config),
    );
    recordBulkRunMetrics(tel, {
      operation: row.operation,
      mode: 'async',
      outcome: chunkResult.failed > 0 ? 'partial' : 'success',
      items: chunkIds.length,
      durationSeconds: Math.max(0, Date.now() - chunkStarted) / 1000,
      tenantId: payload.principal.tenantId,
    });
    for (const item of chunkResult.items) {
      const index = fileIds.indexOf(item.fileId);
      if (index >= 0) items[index] = item;
    }
    cursor = bulkResumeCursor(fileIds, items);
    const partial = buildPartialResult(
      row,
      fileIds,
      items,
      'running',
      startedAt,
    );
    await updateBulkRunProgress(sql, row.id, {
      state: 'running',
      reportJson: JSON.stringify(partial),
      ...(jobId ? { jobId } : {}),
    });
  }

  const summary = buildPartialResult(
    row,
    fileIds,
    items,
    'succeeded',
    startedAt,
    nowIso(),
  );
  const final: BulkResult = {
    ...summary,
    state: bulkRunStateFromResult(summary),
  };
  await updateBulkRunReport(sql, row.id, {
    state: bulkRunStateFromResult(final),
    reportJson: JSON.stringify(final),
    finishedAt: final.finishedAt ?? nowIso(),
  });
  await emitBulkCompleted({
    sql,
    config,
    tenantId: payload.principal.tenantId,
    actor: payload.principal.id,
    summary: bulkLifecycleSummary(final),
  });
  const { touchJobRow } = await import('../jobs/store.js');
  if (jobId) await touchJobRow(sql, jobId, { state: 'succeeded' });
  return {
    bulkId: row.id,
    succeeded: final.succeeded,
    failed: final.failed,
    total: final.total,
  };
}

export function newBulkJobId(): string {
  return createId('job');
}
