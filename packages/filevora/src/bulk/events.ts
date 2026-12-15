import type { ResolvedConfig } from '../config/load.js';
import type { Sql } from '../metadata/sqlite.js';
import type { BulkOperation, BulkResult } from '../types/index.js';
import type { RequestContext } from '../server/request-context.js';

export function bulkAuditDetails(
  ctx: RequestContext,
  details: Record<string, unknown>,
): Record<string, unknown> {
  return ctx.bulkId ? { ...details, bulkId: ctx.bulkId } : details;
}

export interface BulkLifecycleSummary {
  bulkId: string;
  operation: BulkOperation;
  mode: BulkResult['mode'];
  state: BulkResult['state'];
  total: number;
  succeeded: number;
  failed: number;
  skipped: number;
  startedAt: string;
  finishedAt?: string;
}

export function bulkLifecycleSummary(result: BulkResult): BulkLifecycleSummary {
  return {
    bulkId: result.bulkId,
    operation: result.operation,
    mode: result.mode,
    state: result.state,
    total: result.total,
    succeeded: result.succeeded,
    failed: result.failed,
    skipped: result.skipped,
    startedAt: result.startedAt,
    ...(result.finishedAt ? { finishedAt: result.finishedAt } : {}),
  };
}

export async function emitBulkStarted(input: {
  sql: Sql;
  config: ResolvedConfig;
  tenantId: string;
  actor: string;
  bulkId: string;
  operation: BulkOperation;
  mode: BulkResult['mode'];
  total: number;
  jobId?: string;
}): Promise<void> {
  const { recordSystemEvent } = await import('../webhooks/notify.js');
  await recordSystemEvent(input.sql, input.config, {
    tenantId: input.tenantId,
    fileId: null,
    type: 'bulk.started',
    actor: input.actor,
    payload: {
      bulkId: input.bulkId,
      operation: input.operation,
      mode: input.mode,
      total: input.total,
      ...(input.jobId ? { jobId: input.jobId } : {}),
    },
  }).catch(() => undefined);
}

export async function emitBulkCompleted(input: {
  sql: Sql;
  config: ResolvedConfig;
  tenantId: string;
  actor: string;
  summary: BulkLifecycleSummary;
}): Promise<void> {
  const { recordSystemEvent } = await import('../webhooks/notify.js');
  await recordSystemEvent(input.sql, input.config, {
    tenantId: input.tenantId,
    fileId: null,
    type: 'bulk.completed',
    actor: input.actor,
    payload: { ...input.summary },
  }).catch(() => undefined);
}
