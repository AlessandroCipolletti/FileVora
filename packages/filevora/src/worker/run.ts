import type { Job } from 'bullmq';
import type { CreateFilesOptions, ResolvedConfig } from '../config/load.js';
import { resolveConfig } from '../config/load.js';
import type { FilesOptions } from '../config/schema.js';
import { ERROR_CATALOG } from '../errors/catalog.js';
import { isFileSdkError } from '../errors/error.js';
import { openBackend } from '../metadata/backend.js';
import type { Sql } from '../metadata/sqlite.js';
import { findPreset } from '../presets/catalog.js';
import { SYNTHESIZED_PRESET_NAMES } from '../presets/expand.js';
import {
  type ProcessingJobData,
  closeProcessingQueue,
  processingQueue,
  processingQueueName,
  queueScope,
  redisUrlFor,
  startProcessingWorker,
} from '../queue/processing-queue.js';
import {
  flushJobTraceLinks,
  rememberJobTraceLink,
} from '../queue/telemetry-links.js';
import {
  type Telemetry,
  type TelemetryLink,
  type TelemetrySpan,
  telemetryFor,
} from '../telemetry/index.js';
import { attemptCount } from './job-state.js';
import type {
  RetentionCleanupFn,
  RunnableJob,
  WorkerJobHooks,
} from './job-types.js';
import { executeJobInner } from './jobs/execute.js';
import { heartbeatSupervisor } from './supervisor.js';

export type { RetentionCleanupFn, RunnableJob, WorkerJobHooks };

const RETENTION_SCHEDULER = 'filevora-retention';

export interface WorkerRunOptions {
  /** Explicit options. When omitted, the worker reads `FILEVORA_CONFIG_PATH` or the process environment. */
  options?: CreateFilesOptions;
  signal?: AbortSignal;
  /** Process at most one job, then return. Useful for a single recovery pass. */
  once?: boolean;
  /** Stop after this many finished jobs. `once` means 1. */
  limit?: number;
  /** Exit after this many milliseconds with an empty queue. */
  maxIdleMs?: number;
  /** How often a bounded worker run may schedule retention. Defaults to the configured interval. */
  retentionEveryMs?: number;
  /**
   * Prefer FileService.retentionCleanupAll (wired from worker entrypoints) so
   * purgeFile writes audit. Fallback is inline runCleanup without service hooks.
   */
  retentionCleanup?: RetentionCleanupFn;
  runBulkJob?: import('../bulk/async.js').RunBulkJobFn;
  runArchiveJob?: import('../archive/async.js').RunArchiveJobFn;
}

/**
 * Consume the BullMQ processing queue. Importing this function does not start a worker.
 * Several machines can run `filevora worker` against the same REDIS_URL.
 * The child must be configured with `spawn: "never"`.
 */
export async function runWorker(run: WorkerRunOptions = {}): Promise<void> {
  const options = run.options ?? (await readChildOptions());
  const config = resolveConfig(options, process.env);
  const scope = queueScope(config);
  const redisUrl = await redisUrlFor({
    env: config.env,
    redisUrl: config.queue.redisUrl,
  });
  // Always schedule periodic cleanup so expired trash is purged even when
  // retention.enabled is false (ADR 0033). Retention max-age/unused still
  // no-op inside planRetention when disabled.
  {
    const queue = await processingQueue(
      redisUrl,
      processingQueueName(config.env, scope),
    );
    await queue.upsertJobScheduler(
      RETENTION_SCHEDULER,
      {
        every: Math.max(1, config.retention.cleanupIntervalMinutes) * 60_000,
      },
      {
        name: 'retention',
        data: {
          fileId: 'retention',
          tenantId: 'system',
          type: 'retention',
          payload: { dryRun: false },
          schemaVersion: 1,
        },
      },
    );
  }
  const sql = await openBackend(config);
  const limit = run.once ? 1 : run.limit;
  const queueName = processingQueueName(config.env, scope);
  if (limit !== undefined) {
    const queue = await processingQueue(redisUrl, queueName);
    const counts = await queue.getJobCounts(
      'waiting',
      'active',
      'delayed',
      'prioritized',
    );
    // The retention scheduler above always keeps its next run in `delayed`
    // (up to cleanupIntervalMinutes away). It is not work for a bounded run:
    // counting it made `--once` on an empty queue wait for that next run.
    const scheduledRetention = await delayedRetentionRuns(queue);
    const pending =
      (counts.waiting ?? 0) +
      (counts.active ?? 0) +
      Math.max(0, (counts.delayed ?? 0) - scheduledRetention) +
      (counts.prioritized ?? 0);
    if (pending === 0) {
      await sql.close();
      await closeProcessingQueue({
        env: config.env,
        scope,
      });
      return;
    }
  }
  let finished = 0;
  let inflight = 0;
  const worker = startProcessingWorker({
    redisUrl,
    queueName,
    concurrency: limit !== undefined ? 1 : config.processing.concurrency,
    lockDurationMs: Math.max(1000, config.queue.leaseSeconds * 1000),
    processor: async (job) => {
      // BullMQ fetches the next job inside moveToCompleted, before the
      // completed event. Pause first so a bounded run does not lock that job
      // and then abandon it when this run stops.
      if (limit !== undefined && finished >= limit - 1) {
        await worker.pause(true);
      }
      return executeJob(sql, runnableFromBull(job), config, {
        retentionCleanup: run.retentionCleanup,
        runBulkJob: run.runBulkJob,
        runArchiveJob: run.runArchiveJob,
      });
    },
  });
  const beat = setInterval(
    () => heartbeatSupervisor(config, process.pid, config.queue.leaseSeconds),
    500,
  );
  // `filevora.queue.depth` (D17): only worker processes observe the queue,
  // at most every 15 s. The retention scheduler keeps its next run in
  // `delayed`, so a baseline of 1 there is normal.
  const unobserve = observeQueueDepth(config, redisUrl, queueName);
  const stop = async () => {
    unobserve();
    clearInterval(beat);
    await worker.close();
    // Retry-link writes are fire-and-forget; give them a bounded moment.
    await flushJobTraceLinks();
    await sql.close();
  };
  try {
    await new Promise<void>((resolve, reject) => {
      let idleTimer: NodeJS.Timeout | undefined;
      const armIdle = () => {
        if (run.maxIdleMs === undefined) return;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (inflight === 0) resolve();
        }, run.maxIdleMs);
      };
      const finishOne = () => {
        inflight = Math.max(0, inflight - 1);
        finished += 1;
        if (limit !== undefined && finished >= limit && inflight === 0)
          resolve();
        else armIdle();
      };
      worker.on('active', () => {
        inflight += 1;
        clearTimeout(idleTimer);
      });
      worker.on('completed', finishOne);
      worker.on('failed', finishOne);
      worker.on('error', (error) => reject(error));
      // A stop that arrived during startup (Redis, scheduler, database) has
      // already fired; a listener added now would never run.
      if (run.signal?.aborted) {
        resolve();
        return;
      }
      run.signal?.addEventListener('abort', () => resolve(), { once: true });
      armIdle();
      void worker.run();
    });
  } finally {
    await stop();
  }
}

/** Register the queue-depth gauge when a meter is registered; returns its unregister. */
function observeQueueDepth(
  config: ResolvedConfig,
  redisUrl: string,
  queueName: string,
): () => void {
  const tel = telemetryFor(config);
  if (!tel.metering) return () => undefined;
  return tel.observeQueueDepth(async () => {
    const queue = await processingQueue(redisUrl, queueName);
    return queue.getJobCounts(
      'waiting',
      'prioritized',
      'active',
      'delayed',
      'failed',
    );
  });
}

/** 1 when the retention scheduler's next run is waiting in `delayed`, else 0. */
async function delayedRetentionRuns(
  queue: Awaited<ReturnType<typeof processingQueue>>,
): Promise<number> {
  const scheduler = await queue
    .getJobScheduler(RETENTION_SCHEDULER)
    .catch(() => undefined);
  if (!scheduler?.next) return 0;
  const next = await queue
    .getJob(`repeat:${RETENTION_SCHEDULER}:${scheduler.next}`)
    .catch(() => undefined);
  if (!next) return 0;
  return (await next.getState()) === 'delayed' ? 1 : 0;
}

/** Run one processing job on an open metadata connection. Sync tests use this instead of BullMQ. */
export function executeProcessingJob(
  sql: Sql,
  job: RunnableJob,
  config: ResolvedConfig,
  hooks: WorkerJobHooks = {},
): Promise<Record<string, unknown>> {
  return executeJob(
    sql,
    { ...job, source: job.source ?? 'sync' },
    config,
    hooks,
  );
}

function runnableFromBull(job: Job<ProcessingJobData>): RunnableJob {
  return {
    ...(job.id ? { id: job.id } : {}),
    // Copied whole: `data.telemetry` (the trace carrier) stays on it.
    data: job.data,
    opts: { ...(job.opts.attempts ? { attempts: job.opts.attempts } : {}) },
    attemptsMade: job.attemptsMade,
    stalledCounter: job.stalledCounter,
    source: 'queue',
    ...(typeof job.timestamp === 'number' ? { enqueuedAt: job.timestamp } : {}),
    ...(typeof job.processedOn === 'number'
      ? { startedAt: job.processedOn }
      : {}),
  };
}

/** Job types whose payload `preset` names a preset (recorded on the job span). */
const PRESET_JOB_TYPES = new Set(['preset', 'recipe', 'transform', 'hls']);
const MAX_JOB_LINKS = 8;

/**
 * Links for a queued job's span from the untrusted job data: the enqueue span
 * and, for a retry, the failed attempt. Malformed entries are skipped.
 */
function jobLinks(value: unknown): TelemetryLink[] | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { carrier, links } = value as { carrier?: unknown; links?: unknown };
  const out: TelemetryLink[] = [];
  const traceCarrier = (entry: unknown): Record<string, string> | null => {
    if (!entry || typeof entry !== 'object') return null;
    const { traceparent, tracestate } = entry as Record<string, unknown>;
    if (typeof traceparent !== 'string') return null;
    return {
      traceparent,
      ...(typeof tracestate === 'string' ? { tracestate } : {}),
    };
  };
  const enqueue = traceCarrier(carrier);
  if (enqueue) out.push({ carrier: enqueue, type: 'enqueue' });
  if (Array.isArray(links)) {
    for (const entry of links.slice(0, MAX_JOB_LINKS)) {
      const linked = traceCarrier(entry);
      const type = (entry as Record<string, unknown> | null)?.[
        'filevora.link.type'
      ];
      if (linked && (type === 'enqueue' || type === 'retry_of')) {
        out.push({ carrier: linked, type });
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

function jobSpanAttributes(
  job: RunnableJob,
  config: ResolvedConfig,
  queued: boolean,
) {
  const data = job.data;
  const preset = PRESET_JOB_TYPES.has(data.type)
    ? data.payload?.preset
    : undefined;
  return {
    // Messaging attributes only for a job that went through BullMQ.
    ...(queued
      ? {
          'messaging.system': 'bullmq',
          'messaging.operation.type': 'process',
          'messaging.operation.name': 'process',
          'messaging.destination.name': processingQueueName(
            config.env,
            queueScope(config),
          ),
          'messaging.message.id': job.id,
        }
      : {}),
    'filevora.job.id': job.id,
    'filevora.job.type': data.type,
    'filevora.file.id': data.fileId,
    'filevora.tenant.id': data.tenantId,
    'filevora.job.attempt': attemptCount(job),
    // Never payload values: only a preset name that passes the name rule
    // and names a built-in, configured, or synthesized transform preset.
    'filevora.preset':
      typeof preset === 'string' &&
      (SYNTHESIZED_PRESET_NAMES.has(preset) ||
        findPreset(preset, config.presets))
        ? preset
        : undefined,
  } as const;
}

/** A finished job that did no work because it was cancelled or its file was trashed. */
function cancelledResult(result: Record<string, unknown>): boolean {
  return (
    result.cancelled === true ||
    (result.skipped === true && result.reason === 'trashed')
  );
}

/**
 * Run one job attempt inside `filevora.job.process` (CONSUMER, ADR 0037 D7).
 * Queued jobs start a new trace linked to the enqueue span (and to the failed
 * attempt for a retry); sync jobs are children of the caller's span. With
 * telemetry off this is a direct call.
 */
async function executeJob(
  sql: Sql,
  job: RunnableJob,
  config: ResolvedConfig,
  hooks: WorkerJobHooks = {},
): Promise<Record<string, unknown>> {
  const tel = telemetryFor(config);
  if (!tel.active) return executeJobBody(sql, job, config, hooks);
  const queued = job.source === 'queue';
  return tel.span(
    'filevora.job.process',
    () => jobSpanAttributes(job, config, queued),
    (span) => tracedJobBody(sql, job, config, hooks, span, queued, tel),
    {
      kind: 'consumer',
      root: queued,
      ...(queued ? { links: jobLinks(job.data.telemetry) } : {}),
      errorStatus: 'always',
    },
  );
}

async function tracedJobBody(
  sql: Sql,
  job: RunnableJob,
  config: ResolvedConfig,
  hooks: WorkerJobHooks,
  span: TelemetrySpan,
  queued: boolean,
  tel: Telemetry,
): Promise<Record<string, unknown>> {
  // Job metrics (D17) are computed here, apart from the span: with a meter
  // but no tracer (or an unsampled span) `span.set` records nothing.
  const metering = tel.metering;
  const started = metering ? performance.now() : 0;
  if (metering) recordJobWait(tel, job);
  try {
    const result = await executeJobBody(sql, job, config, hooks);
    const outcome = cancelledResult(result) ? 'cancelled' : 'succeeded';
    span.set({ 'filevora.outcome': outcome });
    if (metering) recordJobEnd(tel, job, started, outcome, true);
    return result;
  } catch (error) {
    // Same rule BullMQ applies: an UnrecoverableError or the last attempt
    // ends the job. Sync mode never retries.
    const terminal =
      !queued ||
      (error instanceof Error && error.name === 'UnrecoverableError') ||
      attemptCount(job) >= (job.opts.attempts ?? 1);
    span.set({
      'filevora.job.terminal': terminal,
      'filevora.outcome': terminal ? 'failed' : 'retried',
    });
    if (metering) {
      const code = jobErrorCode(error);
      // A thrown CANCELLED is a cancel, not a failure (D15).
      if (code === 'CANCELLED') {
        recordJobEnd(tel, job, started, 'cancelled', true);
      } else {
        recordJobEnd(
          tel,
          job,
          started,
          terminal ? 'failed' : 'retried',
          terminal,
          code,
        );
      }
    }
    // Fire-and-forget: the failure reaches BullMQ without waiting on Redis.
    if (queued && job.id && span.recording)
      rememberFailedAttempt(config, job.id);
    throw error;
  }
}

/**
 * `filevora.job.wait`: enqueue (BullMQ `job.timestamp`) to the start of this
 * attempt, so a retry includes its backoff. Sync jobs have no enqueue time.
 */
function recordJobWait(tel: Telemetry, job: RunnableJob): void {
  if (job.enqueuedAt === undefined) return;
  const start = job.startedAt ?? Date.now();
  tel.record('filevora.job.wait', Math.max(0, start - job.enqueuedAt) / 1000, {
    'filevora.job.type': job.data.type,
    'filevora.tenant.id': job.data.tenantId,
  });
}

/** `filevora.job.count`, `.duration`, and (terminal outcomes) `.attempts`. */
function recordJobEnd(
  tel: Telemetry,
  job: RunnableJob,
  started: number,
  outcome: 'succeeded' | 'failed' | 'retried' | 'cancelled',
  terminal: boolean,
  code?: string,
): void {
  const type = job.data.type;
  const tenant = job.data.tenantId;
  tel.count('filevora.job.count', 1, {
    'filevora.job.type': type,
    'filevora.outcome': outcome,
    'filevora.error.code': code,
    'filevora.tenant.id': tenant,
  });
  tel.record('filevora.job.duration', (performance.now() - started) / 1000, {
    'filevora.job.type': type,
    'filevora.outcome': outcome,
    'filevora.tenant.id': tenant,
  });
  if (terminal) {
    tel.record('filevora.job.attempts', attemptCount(job), {
      'filevora.job.type': type,
      'filevora.tenant.id': tenant,
    });
  }
}

/**
 * Error code of a failed attempt: the SDK code, or the catalog code that
 * `handleJobFailure` put in front of the rethrown plain `Error`
 * (`CODE: message`), else `_OTHER`. Never the message.
 */
function jobErrorCode(error: unknown): string {
  if (isFileSdkError(error)) return String(error.code);
  if (error instanceof Error) {
    const match = /^([A-Z][A-Z0-9_]{1,63}): /.exec(error.message);
    if (match?.[1] && match[1] in ERROR_CATALOG) return match[1];
  }
  return '_OTHER';
}

/** Store the failed attempt's `traceparent` for a later retry link (D7). */
function rememberFailedAttempt(config: ResolvedConfig, jobId: string): void {
  const traceparent = telemetryFor(config).traceparent();
  // Sampled spans only: an unsampled span is never exported, so a link to it
  // would point nowhere.
  const flags = Number.parseInt(traceparent?.slice(-2) ?? '', 16);
  if (!traceparent || !(flags & 1)) return;
  rememberJobTraceLink(
    {
      env: config.env,
      redisUrl: config.queue.redisUrl,
      scope: queueScope(config),
      failedRetentionDays: config.jobs.failedRetentionDays,
    },
    jobId,
    traceparent,
  );
}

async function executeJobBody(
  sql: Sql,
  job: RunnableJob,
  config: ResolvedConfig,
  hooks: WorkerJobHooks = {},
): Promise<Record<string, unknown>> {
  const result = await executeJobInner(sql, job, config, hooks);
  // A job skipped because its file was trashed mid-flight is cancelled, not
  // succeeded. Never overwrites a terminal state already committed.
  if (job.id && result.skipped === true && result.reason === 'trashed') {
    const { finishActiveJobRow } = await import('../jobs/store.js');
    await finishActiveJobRow(sql, job.id, { state: 'cancelled' });
  }
  return result;
}

async function readChildOptions(): Promise<FilesOptions> {
  const configPath = process.env.FILEVORA_CONFIG_PATH;
  if (!configPath) return {};
  const { readFileSync } = await import('node:fs');
  return JSON.parse(readFileSync(configPath, 'utf8')) as FilesOptions;
}
