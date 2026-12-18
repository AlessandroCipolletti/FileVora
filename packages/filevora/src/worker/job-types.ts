import type { RunArchiveJobFn } from '../archive/async.js';
import type { RunBulkJobFn } from '../bulk/async.js';
import type { ResolvedConfig } from '../config/load.js';
import type { ProcessingJobData } from '../queue/processing-queue.js';

export type TouchJobRow = typeof import('../jobs/store.js').touchJobRow;

export type RetentionCleanupFn = (
  config: ResolvedConfig,
  opts: { dryRun?: boolean },
) => Promise<object>;

export type WorkerJobHooks = {
  retentionCleanup?: RetentionCleanupFn;
  runBulkJob?: RunBulkJobFn;
  runArchiveJob?: RunArchiveJobFn;
};

export interface RunnableJob {
  id?: string;
  data: ProcessingJobData;
  opts: { attempts?: number };
  attemptsMade?: number;
  /** BullMQ stall count; included so SQL attempts match public getJob. */
  stalledCounter?: number;
  /**
   * `queue`: taken from BullMQ, the job span starts a new trace linked to the
   * enqueue span. `sync`: run inline by `dispatchJob`, the job span is a child
   * of the caller's span (ADR 0037 D7). Defaults to `sync`.
   */
  source?: 'queue' | 'sync';
  /** BullMQ enqueue time (epoch ms). */
  enqueuedAt?: number;
  /** BullMQ start time of this attempt (epoch ms). */
  startedAt?: number;
}
