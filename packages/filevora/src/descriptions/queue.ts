import type { ResolvedConfig } from '../config/load.js';
import type { Sql } from '../metadata/sqlite.js';
import {
  enqueueProcessingJob,
  processingJobLive,
  queueScope,
  removeProcessingJob,
} from '../queue/processing-queue.js';
import type { StorageDriver } from '../types/index.js';
import { runAssetDescription } from './run.js';

/**
 * Queue a description without failing the asset. Sync mode runs it in process.
 *
 * Every processing path calls this when it finishes, so it has to be safe to call more than
 * once: it does nothing when the asset did not ask for a description, when the description is
 * already `done` or `failed`, or when one is already queued or running for the asset.
 */
export async function enqueueAssetDescription(
  sql: Sql,
  storage: StorageDriver,
  config: ResolvedConfig,
  fileId: string,
  options: {
    allowOriginal?: boolean;
    retrigger?: boolean;
    requestedBy?: string;
  } = {},
): Promise<void> {
  if (!config.descriptions.apiKey) return;
  const row = await sql.get<{
    describe_requested: number | null;
    description_status: string | null;
    tenant_id: string;
    trashed_at: string | null;
  }>(
    'SELECT describe_requested, description_status, tenant_id, trashed_at FROM files WHERE id = ?',
    [fileId],
  );
  if (!row || row.describe_requested !== 1) return;
  // Do not queue descriptions for trashed assets (restore re-queues if needed).
  if (row.trashed_at) return;
  if (
    row.description_status === 'done' ||
    row.description_status === 'failed'
  ) {
    return;
  }
  if (config.processing.mode === 'sync') {
    await runAssetDescription(sql, storage, config, fileId, options);
    return;
  }
  const target = {
    env: config.env,
    redisUrl: config.queue.redisUrl,
    scope: queueScope(config),
  };
  const early = `describe_${fileId}`;
  const ready = `describe_ready_${fileId}`;
  const manual = `describe_manual_${fileId}`;
  for (const id of [early, ready, manual]) {
    if (await processingJobLive({ ...target, id })) return;
  }
  // A finished manual job would block the same id, so clear it before queuing the next run.
  if (options.retrigger) await removeProcessingJob({ ...target, id: manual });
  const jobId = options.retrigger
    ? manual
    : options.allowOriginal
      ? ready
      : early;
  const payload = {
    schemaVersion: 1,
    allowOriginal: options.allowOriginal === true,
  };
  const { insertJobRow, safeJobDescriptor } = await import('../jobs/store.js');
  await insertJobRow(sql, {
    id: jobId,
    tenantId: row.tenant_id,
    fileId,
    type: 'describe',
    maxAttempts: 1,
    requestedBy: options.requestedBy,
    descriptor: safeJobDescriptor('describe', payload),
  }).catch(() => undefined);
  await enqueueProcessingJob({
    ...target,
    id: jobId,
    fileId,
    tenantId: row.tenant_id,
    type: 'describe',
    payload,
    maxAttempts: 1,
    backoffMs: config.queue.backoffBaseMs,
    failedRetentionDays: config.jobs.failedRetentionDays,
  });
}
