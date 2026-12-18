import type { ResolvedConfig } from '../config/load.js';
import { enqueueAssetDescription } from '../descriptions/queue.js';
import type { Sql } from '../metadata/sqlite.js';
import type { StorageDriver } from '../types/index.js';
import type { RunnableJob } from './job-types.js';

export const JOB_NOT_HANDLED: unique symbol = Symbol(
  'filevora-job-not-handled',
);
export type JobNotHandled = typeof JOB_NOT_HANDLED;

export function attemptCount(job: RunnableJob): number {
  return (job.attemptsMade ?? 0) + (job.stalledCounter ?? 0) + 1;
}

/**
 * Start the description once an asset is finished, in every processing path. It does nothing
 * when none was requested or one is already running or finished, and it never throws: a
 * description problem must not fail or change the job.
 */
export async function ensureDescription(
  sql: Sql,
  storage: StorageDriver,
  config: ResolvedConfig,
  fileId: string,
): Promise<void> {
  await enqueueAssetDescription(sql, storage, config, fileId, {
    allowOriginal: true,
  }).catch(() => undefined);
}

/** True when `cancelJob` already marked the job row cancelled. */
export async function jobCancelled(sql: Sql, jobId: string): Promise<boolean> {
  const row = await sql.get<{ state: string }>(
    'SELECT state FROM filevora_jobs WHERE id = ?',
    [jobId],
  );
  return row?.state === 'cancelled';
}

/** True when the asset is soft-trashed; workers must not write variants/descriptions. */
export async function fileIsTrashed(
  sql: Sql,
  fileId: string,
): Promise<boolean> {
  const row = await sql.get<{ trashed_at: string | null }>(
    'SELECT trashed_at FROM files WHERE id = ?',
    [fileId],
  );
  return Boolean(row?.trashed_at);
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
