import type { ResolvedConfig } from '../../config/load.js';
import { openBackend } from '../../metadata/backend.js';
import { described, type DoctorCheck } from '../check.js';

import { withTimeout } from './platform.js';

const DAY_MS = 86_400_000;
/** Match jobs/reconcile.ts LOST_TIMEOUT_MARGIN_SECONDS. */
const JOB_LOST_TIMEOUT_MARGIN_SECONDS = 60;
/** Failed jobs in 24h that imply systemic processing problems. */
const JOBS_FAILED_24H_WARN = 25;
/** Lost job rows that imply reconciliation is finding stuck work. */
const JOBS_LOST_WARN = 10;
/** BullMQ failed-set size that is large relative to retention. */
const REDIS_FAILED_SET_WARN = 500;
/** Event-log rows that imply retention cleanup is not draining. */
const EVENTS_LOG_SIZE_WARN = 50_000;
/** Failed webhook deliveries in 24h when a URL is configured. */
const WEBHOOK_FAILED_24H_WARN = 3;

export async function jobsAndEventsChecks(
  config: ResolvedConfig,
  env: NodeJS.ProcessEnv,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const now = Date.now();
  const cutoff24h = new Date(now - DAY_MS).toISOString();
  const stuckBefore = new Date(
    now -
      (config.queue.timeoutSeconds + JOB_LOST_TIMEOUT_MARGIN_SECONDS) * 1000,
  ).toISOString();

  try {
    const sql = await openBackend(config);
    try {
      const failedRows = await sql.all<{ n: number | string }>(
        `SELECT COUNT(*) AS n FROM filevora_jobs
         WHERE state = 'failed'
           AND COALESCE(finished_at, updated_at) >= ?`,
        [cutoff24h],
      );
      const failed24h = Number(failedRows[0]?.n ?? 0);
      checks.push(
        described({
          id: 'jobs-failed-24h',
          status: failed24h >= JOBS_FAILED_24H_WARN ? 'warn' : 'pass',
          required: false,
          message:
            failed24h === 0
              ? 'No failed jobs in the last 24 hours.'
              : `${failed24h} failed job(s) in the last 24 hours.`,
          code:
            failed24h >= JOBS_FAILED_24H_WARN ? 'DOCTOR_JOBS_FAILED_24H' : 'OK',
          explanation:
            'Terminal failures in filevora_jobs after attempts are exhausted.',
          fix:
            failed24h >= JOBS_FAILED_24H_WARN
              ? 'Inspect with `filevora jobs list --state failed`, then retry or reprocess after fixing the cause (for example FFmpeg).'
              : 'No change is required.',
        }),
      );

      const stuckRows = await sql.all<{ n: number | string }>(
        `SELECT COUNT(*) AS n FROM filevora_jobs
         WHERE state IN ('queued', 'running')
           AND COALESCE(started_at, updated_at, queued_at) <= ?`,
        [stuckBefore],
      );
      const stuck = Number(stuckRows[0]?.n ?? 0);
      checks.push(
        described({
          id: 'jobs-stuck',
          status: stuck > 0 ? 'warn' : 'pass',
          required: false,
          message:
            stuck === 0
              ? 'No stuck queued/running jobs beyond the processing timeout.'
              : `${stuck} queued/running job(s) older than the processing timeout (plus margin).`,
          code: stuck > 0 ? 'DOCTOR_JOBS_STUCK' : 'OK',
          explanation:
            'Reconciliation marks these lost when BullMQ is missing them or the worker lease timed out.',
          fix:
            stuck > 0
              ? 'Confirm `filevora worker` is running, then wait for reconcile or retry lost jobs.'
              : 'No change is required.',
        }),
      );

      const lostRows = await sql.all<{ n: number | string }>(
        `SELECT COUNT(*) AS n FROM filevora_jobs WHERE state = 'lost'`,
      );
      const lost = Number(lostRows[0]?.n ?? 0);
      checks.push(
        described({
          id: 'jobs-lost',
          status: lost >= JOBS_LOST_WARN ? 'warn' : 'pass',
          required: false,
          message:
            lost === 0
              ? 'No lost jobs in the host database.'
              : `${lost} lost job(s) in the host database.`,
          code: lost >= JOBS_LOST_WARN ? 'DOCTOR_JOBS_LOST' : 'OK',
          explanation:
            'lost means reconciliation could not find the BullMQ job or the job timed out. Lost jobs are retryable.',
          fix:
            lost >= JOBS_LOST_WARN
              ? 'Retry with `filevora jobs retry --failed` or `files.retryJob` after the worker is healthy.'
              : 'No change is required.',
        }),
      );

      const eventRows = await sql.all<{
        n: number | string;
        oldest: string | null;
      }>(
        `SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM filevora_events`,
      );
      const eventCount = Number(eventRows[0]?.n ?? 0);
      const oldestEvent = eventRows[0]?.oldest ?? null;
      const oldestAgeMs =
        oldestEvent !== null ? now - Date.parse(oldestEvent) : 0;
      const oldestBeyondRetention =
        oldestEvent !== null &&
        Number.isFinite(oldestAgeMs) &&
        oldestAgeMs > config.events.retentionDays * DAY_MS;
      const eventsLarge = eventCount >= EVENTS_LOG_SIZE_WARN;
      const eventsWarn = oldestBeyondRetention || eventsLarge;
      const oldestLabel =
        oldestEvent === null
          ? 'none'
          : `${Math.max(0, Math.floor(oldestAgeMs / DAY_MS))} day(s) old`;
      checks.push(
        described({
          id: 'events-log',
          status: eventsWarn ? 'warn' : 'pass',
          required: false,
          message:
            eventCount === 0
              ? 'Event log is empty.'
              : `Event log has ${eventCount} row(s); oldest is ${oldestLabel} (retention ${config.events.retentionDays} day(s)).`,
          code: eventsWarn ? 'DOCTOR_EVENTS_LOG' : 'OK',
          explanation:
            'filevora_events is pruned by the worker retention scheduler using FILEVORA_EVENTS_RETENTION_DAYS.',
          fix: eventsWarn
            ? 'Start `filevora worker`, or run cleanup so old events are pruned. Consumers past retention get EVENTS_CURSOR_EXPIRED.'
            : 'No change is required.',
        }),
      );

      if (config.webhooks.url) {
        const webhookFailedRows = await sql.all<{ n: number | string }>(
          `SELECT COUNT(*) AS n FROM filevora_jobs
           WHERE type = 'webhook' AND state = 'failed'
             AND COALESCE(finished_at, updated_at) >= ?`,
          [cutoff24h],
        );
        const webhookFailed = Number(webhookFailedRows[0]?.n ?? 0);
        checks.push(
          described({
            id: 'webhook-delivery',
            status: webhookFailed >= WEBHOOK_FAILED_24H_WARN ? 'warn' : 'pass',
            required: false,
            message:
              webhookFailed === 0
                ? 'No failed webhook delivery jobs in the last 24 hours.'
                : `${webhookFailed} failed webhook delivery job(s) in the last 24 hours.`,
            code:
              webhookFailed >= WEBHOOK_FAILED_24H_WARN
                ? 'DOCTOR_WEBHOOK_DELIVERY'
                : 'OK',
            explanation:
              'Webhook delivery is driven from the event outbox. Failures appear as type=webhook jobs.',
            fix:
              webhookFailed >= WEBHOOK_FAILED_24H_WARN
                ? 'Check FILEVORA_WEBHOOK_URL reachability and signature verification on the receiver. Retry failed webhook jobs after fixing the endpoint.'
                : 'No change is required.',
          }),
        );
      } else {
        checks.push(
          described({
            id: 'webhook-delivery',
            status: 'pass',
            required: false,
            message:
              'Webhook delivery is not configured (no FILEVORA_WEBHOOK_URL).',
            code: 'OK',
            explanation:
              'Lifecycle events still go to the event log. Set a webhook URL when push delivery is needed.',
            fix: 'No change is required.',
          }),
        );
      }
    } finally {
      await sql.close();
    }
  } catch {
    for (const id of [
      'jobs-failed-24h',
      'jobs-stuck',
      'jobs-lost',
      'events-log',
      'webhook-delivery',
    ] as const) {
      checks.push(
        described({
          id,
          status: 'warn',
          required: false,
          message: 'Could not query job or event tables for doctor checks.',
          code: 'DOCTOR_JOBS_EVENTS_UNREACHABLE',
          explanation:
            'The database was unreachable or filevora_jobs / filevora_events are missing.',
          fix: 'Check FILEVORA_DATABASE_URL and run npx filevora migrate.',
        }),
      );
    }
  }

  checks.push(await redisFailedSetCheck(config, env));
  return checks;
}

async function redisFailedSetCheck(
  config: ResolvedConfig,
  env: NodeJS.ProcessEnv,
): Promise<DoctorCheck> {
  const url = env.REDIS_URL || config.queue.redisUrl || '';
  const retentionDays = config.jobs.failedRetentionDays;
  if (!url) {
    return described({
      id: 'jobs-redis-failed',
      status: 'warn',
      required: false,
      message: 'Redis failed-set was not checked because REDIS_URL is unset.',
      code: 'DOCTOR_REDIS_UNSET',
      explanation:
        'BullMQ failed jobs are retained for FILEVORA_JOB_FAILED_RETENTION_DAYS.',
      fix: 'Set REDIS_URL so doctor can compare the failed set to retention.',
    });
  }
  const { Redis } = await import('ioredis');
  const { Queue } = await import('bullmq');
  const { processingQueueName, queueScope } =
    await import('../../queue/processing-queue.js');
  const connection = new Redis(url, {
    connectTimeout: 800,
    maxRetriesPerRequest: 1,
    lazyConnect: true,
    retryStrategy: () => null,
    enableOfflineQueue: false,
  });
  connection.on('error', () => undefined);
  connection.on('connect', () => {
    (
      connection as unknown as { stream?: { unref?: () => void } }
    ).stream?.unref?.();
  });
  const queue = new Queue(processingQueueName(config.env, queueScope(config)), {
    connection,
  });
  try {
    const counts = await withTimeout(queue.getJobCounts('failed'), 2000);
    const failedCount = counts.failed ?? 0;
    let oldestAgeMs = 0;
    if (failedCount > 0) {
      const failedJobs = await withTimeout(
        queue.getJobs(['failed'], 0, 0, true),
        2000,
      );
      const finished = failedJobs[0]?.finishedOn;
      if (typeof finished === 'number' && Number.isFinite(finished)) {
        oldestAgeMs = Date.now() - finished;
      }
    }
    const olderThanRetention =
      oldestAgeMs > retentionDays * DAY_MS && failedCount > 0;
    const large = failedCount >= REDIS_FAILED_SET_WARN;
    const warn = olderThanRetention || large;
    const ageLabel =
      failedCount === 0
        ? 'empty'
        : oldestAgeMs > 0
          ? `oldest sampled ~${Math.max(0, Math.floor(oldestAgeMs / DAY_MS))} day(s)`
          : 'age unknown';
    return described({
      id: 'jobs-redis-failed',
      status: warn ? 'warn' : 'pass',
      required: false,
      message: `BullMQ failed set has ${failedCount} job(s) (${ageLabel}); retention is ${retentionDays} day(s).`,
      code: warn ? 'DOCTOR_JOBS_REDIS_FAILED' : 'OK',
      explanation:
        'removeOnFail age follows FILEVORA_JOB_FAILED_RETENTION_DAYS. Durable history stays in filevora_jobs.',
      fix: warn
        ? 'Confirm workers use the current SDK so removeOnFail is aged. Durable history is in the host database.'
        : 'No change is required.',
    });
  } catch {
    return described({
      id: 'jobs-redis-failed',
      status: 'warn',
      required: false,
      message: 'Could not read the BullMQ failed set.',
      code: 'DOCTOR_JOBS_REDIS_FAILED',
      explanation:
        'Redis or the processing queue did not answer a failed-set read.',
      fix: 'Start Redis at REDIS_URL and confirm the port is reachable.',
    });
  } finally {
    await queue.close().catch(() => undefined);
    connection.disconnect();
  }
}
