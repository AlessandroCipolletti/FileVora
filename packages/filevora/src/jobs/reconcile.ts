import type { ResolvedConfig } from '../config/load.js';
import type { Sql } from '../metadata/sqlite.js';
import {
  processingQueue,
  processingQueueName,
  queueScope,
  redisUrlFor,
} from '../queue/processing-queue.js';
import { touchJobRow, type JobRow } from './store.js';

const DAY_MS = 86_400_000;
/** Margin beyond FILEVORA_JOB_TIMEOUT_SECONDS before a running job is lost. */
const LOST_TIMEOUT_MARGIN_SECONDS = 60;

export interface JobReconcileReport {
  markedLost: number;
  prunedHistory: number;
  prunedEvents: number;
}

/**
 * Mark stuck/missing jobs lost, prune finished job history and old events.
 * Safe to call from the retention cleanup loop.
 */
export async function reconcileJobsAndEvents(input: {
  sql: Sql;
  config: ResolvedConfig;
  nowMs?: number;
}): Promise<JobReconcileReport> {
  const now = input.nowMs ?? Date.now();
  const nowIsoString = new Date(now).toISOString();
  let markedLost = 0;

  const active = await input.sql.all<JobRow>(
    `SELECT * FROM filevora_jobs WHERE state IN ('queued', 'running')`,
  );

  let queue: Awaited<ReturnType<typeof processingQueue>> | undefined;
  try {
    const redisUrl = await redisUrlFor({
      env: input.config.env,
      redisUrl: input.config.queue.redisUrl,
    });
    queue = await processingQueue(
      redisUrl,
      processingQueueName(input.config.env, queueScope(input.config)),
    );
  } catch {
    queue = undefined;
  }

  const timeoutMs =
    (input.config.queue.timeoutSeconds + LOST_TIMEOUT_MARGIN_SECONDS) * 1000;

  for (const row of active) {
    let missing = false;
    if (queue) {
      try {
        const job = await queue.getJob(row.id);
        missing = !job;
        if (job) {
          const state = await job.getState();
          if (
            state === 'completed' ||
            state === 'failed' ||
            state === 'unknown'
          ) {
            // BullMQ finished but DB lagged; leave for next pass after worker write.
            // If still active in DB after timeout, mark lost below.
          } else {
            missing = false;
          }
        }
      } catch {
        // Redis blip: skip this row.
        continue;
      }
    }

    const anchor = Date.parse(
      row.started_at ?? row.updated_at ?? row.queued_at,
    );
    const timedOut =
      row.state === 'running' &&
      Number.isFinite(anchor) &&
      now - anchor > timeoutMs;

    if (missing || timedOut) {
      await touchJobRow(input.sql, row.id, {
        state: 'lost',
        finishedAt: nowIsoString,
        errorCode: timedOut ? 'TIMEOUT' : 'NOT_FOUND',
        errorMessage: timedOut
          ? 'Job exceeded the processing timeout without a worker lease.'
          : 'Job was missing from BullMQ during reconciliation.',
      });
      markedLost += 1;
    }
  }

  const historyCutoff = new Date(
    now - input.config.jobs.historyDays * DAY_MS,
  ).toISOString();
  await input.sql.run(
    `DELETE FROM filevora_jobs
     WHERE state IN ('succeeded', 'failed', 'cancelled', 'lost')
       AND COALESCE(finished_at, updated_at) < ?`,
    [historyCutoff],
  );

  const eventsCutoff = new Date(
    now - input.config.events.retentionDays * DAY_MS,
  ).toISOString();
  await input.sql.run(`DELETE FROM filevora_events WHERE created_at < ?`, [
    eventsCutoff,
  ]);

  return {
    markedLost,
    prunedHistory: 0,
    prunedEvents: 0,
  };
}
