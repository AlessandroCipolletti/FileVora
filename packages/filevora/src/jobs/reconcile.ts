import type { ResolvedConfig } from '../config/load.js';
import type { Sql } from '../metadata/sqlite.js';
import {
  processingQueue,
  processingQueueName,
  queueScope,
  redisUrlFor,
} from '../queue/processing-queue.js';
import { telemetryFor } from '../telemetry/index.js';
import { touchJobRow, type JobRow } from './store.js';

const DAY_MS = 86_400_000;
/** Margin beyond FILEVORA_JOB_TIMEOUT_SECONDS before a running job is lost. */
const LOST_TIMEOUT_MARGIN_SECONDS = 60;

export interface JobReconcileReport {
  markedLost: number;
  prunedHistory: number;
  prunedEvents: number;
  /** Failed BullMQ jobs older than jobs.failedRetentionDays removed from Redis. */
  prunedFailedQueueJobs: number;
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
  // `filevora.count` = jobs marked lost. Database calls are not traced here
  // (the host's driver instrumentation does that).
  return telemetryFor(input.config).span(
    'filevora.jobs.reconcile',
    {},
    async (span) => {
      const report = await reconcile(input);
      span.set({ 'filevora.count': report.markedLost });
      return report;
    },
  );
}

async function reconcile(input: {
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
        if (!job) {
          missing = true;
        } else {
          const state = await job.getState();
          // Worker writes the terminal DB state before BullMQ marks the job
          // complete. A terminal BullMQ job with a still-active DB row means
          // that write was lost; mark lost so the host can retry.
          missing =
            state === 'completed' || state === 'failed' || state === 'unknown';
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
      // `filevora.job.count` outcome `lost` (D17): one per job, type from the row.
      const tel = telemetryFor(input.config);
      if (tel.metering) {
        tel.count('filevora.job.count', 1, {
          'filevora.job.type': row.type,
          'filevora.outcome': 'lost',
          'filevora.error.code': timedOut ? 'TIMEOUT' : 'NOT_FOUND',
          'filevora.tenant.id': row.tenant_id,
        });
      }
    }
  }

  // Failed jobs carry removeOnFail.age = failedRetentionDays, but BullMQ only
  // applies it lazily (when another job fails) and never to jobs enqueued
  // before 1.3.0 with removeOnFail: false. Sweep explicitly; the DB row keeps
  // the history.
  let prunedFailedQueueJobs = 0;
  if (queue) {
    try {
      const graceMs = Math.max(
        0,
        Math.floor(input.config.jobs.failedRetentionDays * DAY_MS),
      );
      for (;;) {
        const removed = await queue.clean(graceMs, 1000, 'failed');
        prunedFailedQueueJobs += removed.length;
        if (removed.length < 1000) break;
      }
    } catch {
      // Redis blip: the next cleanup pass retries.
    }
  }

  const historyCutoff = new Date(
    now - input.config.jobs.historyDays * DAY_MS,
  ).toISOString();
  const historyCount = await input.sql.get<{ n: number | string }>(
    `SELECT COUNT(*) AS n FROM filevora_jobs
     WHERE state IN ('succeeded', 'failed', 'cancelled', 'lost')
       AND COALESCE(finished_at, updated_at) < ?`,
    [historyCutoff],
  );
  await input.sql.run(
    `DELETE FROM filevora_jobs
     WHERE state IN ('succeeded', 'failed', 'cancelled', 'lost')
       AND COALESCE(finished_at, updated_at) < ?`,
    [historyCutoff],
  );

  const eventsCutoff = new Date(
    now - input.config.events.retentionDays * DAY_MS,
  ).toISOString();
  const eventsCount = await input.sql.get<{ n: number | string }>(
    `SELECT COUNT(*) AS n FROM filevora_events WHERE created_at < ?`,
    [eventsCutoff],
  );
  await input.sql.run(`DELETE FROM filevora_events WHERE created_at < ?`, [
    eventsCutoff,
  ]);

  return {
    markedLost,
    prunedHistory: Number(historyCount?.n ?? 0),
    prunedEvents: Number(eventsCount?.n ?? 0),
    prunedFailedQueueJobs,
  };
}
