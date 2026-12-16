import type { Job } from 'bullmq';
import type { CreateFilesOptions, ResolvedConfig } from '../config/load.js';
import { resolveConfig } from '../config/load.js';
import type { FilesOptions } from '../config/schema.js';
import { enqueueAssetDescription } from '../descriptions/queue.js';
import { runAssetDescription } from '../descriptions/run.js';
import { ERROR_CATALOG } from '../errors/catalog.js';
import { fail, isFileSdkError } from '../errors/error.js';
import { assetObjectKey, nowIso, sha256 } from '../ids.js';
import { openBackend } from '../metadata/backend.js';
import type { Sql } from '../metadata/sqlite.js';
import {
  type MediaTransform,
  publishAudioPreset,
  publishRecipe,
  publishVideoPreset,
} from '../processors/ffmpeg.js';
import { publishImagePreset } from '../processors/image.js';
import { publishMediaLibrary } from '../processors/media-library.js';
import { smartCropRunOptions } from '../smart-crop/config.js';
import { invalidateDeliveryCache } from '../security/delivery-cache.js';
import { invalidateUsageCache } from '../security/usage-cache.js';
import { publishNamedPreset } from '../presets/publish.js';
import { HLS_JOB_TYPE, hlsJobOptions, stateAfterHlsStop } from '../hls/job.js';
import { resolveHlsOptions } from '../hls/options.js';
import { publishHlsPackage } from '../hls/publish.js';
import { combinedHlsPresetNames, findPreset } from '../presets/catalog.js';
import {
  framePresetFromPayload,
  hlsPresetFromPayload,
  hlsTransformPresetDefaults,
  pdfStillPresetFromPayload,
  audioToolPresetFromPayload,
  SYNTHESIZED_PRESET_NAMES,
} from '../presets/expand.js';
import {
  assertQuotaLimits,
  quotaFromJobPayload,
  quotaRejectionSource,
} from '../server/quota.js';
import { applyAssetTransform } from '../transform/apply.js';
import type { FileTransformOperation } from '../transform/schema.js';
import {
  type ProcessingJobData,
  redisUrlFor,
  closeProcessingQueue,
  processingQueue,
  processingQueueName,
  queueScope,
  recordProcessingProgress,
  recordRunnerPid,
  startProcessingWorker,
} from '../queue/processing-queue.js';
import { JOB_SCHEMA_VERSION } from '../version.js';
import { postWebhook, type WebhookEventName } from '../webhooks/deliver.js';
import { redactString } from '../redact.js';
import { runCleanup } from '../retention/cleanup.js';
import { fileKindOf } from '../telemetry/attributes.js';
import {
  type Telemetry,
  type TelemetryLink,
  type TelemetrySpan,
  telemetryFor,
} from '../telemetry/index.js';
import {
  flushJobTraceLinks,
  rememberJobTraceLink,
} from '../queue/telemetry-links.js';
import { mergePdfBuffers, splitPdfBuffer } from '../processors/pdf-tools.js';
import { openStorage, readAll } from '../storage/stage.js';
import type { StorageDriver } from '../types/index.js';
import { ensureContentPlaceholder } from '../placeholders/step.js';
import { heartbeatSupervisor } from './supervisor.js';

const RETENTION_SCHEDULER = 'filevora-retention';

export type RetentionCleanupFn = (
  config: ResolvedConfig,
  opts: { dryRun?: boolean },
) => Promise<object>;

export type WorkerJobHooks = {
  retentionCleanup?: RetentionCleanupFn;
  runBulkJob?: import('../bulk/async.js').RunBulkJobFn;
  runArchiveJob?: import('../archive/async.js').RunArchiveJobFn;
};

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

function attemptCount(job: RunnableJob): number {
  return (job.attemptsMade ?? 0) + (job.stalledCounter ?? 0) + 1;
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

async function runRetentionSweep(
  sql: Sql,
  storage: Awaited<ReturnType<typeof openStorage>>,
  config: ResolvedConfig,
  dryRun: boolean,
  hooks: WorkerJobHooks,
): Promise<Record<string, unknown>> {
  if (hooks.retentionCleanup) {
    return {
      ...(await hooks.retentionCleanup(config, { dryRun })),
    };
  }
  // Fallback when entrypoints omit the FileService hook (e.g. some unit tests).
  const report = await runCleanup({
    sql,
    storage,
    retention: config.retention,
    uploadTtlSeconds: config.upload.ttlSeconds,
    hlsPresetNames: combinedHlsPresetNames(config.presets),
    dryRun,
    purgeEmbeddings: true,
  });
  const { cleanupExpiredArchives } = await import('../archive/cleanup.js');
  const archiveCleanup = await cleanupExpiredArchives({
    sql,
    storage,
    dryRun,
  });
  if (!dryRun) {
    const { reconcileJobsAndEvents } = await import('../jobs/reconcile.js');
    await reconcileJobsAndEvents({ sql, config }).catch(() => undefined);
  }
  return { ...report, ...archiveCleanup };
}

async function executeJobInner(
  sql: Sql,
  job: RunnableJob,
  config: ResolvedConfig,
  workerHooks: WorkerJobHooks = {},
): Promise<Record<string, unknown>> {
  const data = job.data;
  const jobId = job.id;
  const { touchJobRow, SYSTEM_JOB_TYPES } = await import('../jobs/store.js');
  // An `hls` job cancelled while queued (its queue entry could not be
  // removed in time) must not start. Sync mode reuses `inline_{fileId}`.
  if (
    data.type === HLS_JOB_TYPE &&
    jobId &&
    config.processing.mode !== 'sync' &&
    (await jobCancelled(sql, jobId))
  ) {
    return { cancelled: true };
  }
  if (data.type === 'bulk' && jobId && (await jobCancelled(sql, jobId))) {
    const payload = data.payload as {
      bulkId?: string;
      principal?: { id: string; tenantId: string };
      deniedFileIds?: string[];
    };
    if (!payload.bulkId || !payload.principal?.tenantId) {
      return { cancelled: true };
    }
    return invokeBulkJob(workerHooks, config, sql, jobId, {
      schemaVersion: 1,
      bulkId: payload.bulkId,
      principal: payload.principal,
      ...(payload.deniedFileIds
        ? { deniedFileIds: payload.deniedFileIds }
        : {}),
    });
  }
  if (data.type === 'archive' && jobId && (await jobCancelled(sql, jobId))) {
    const payload = data.payload as {
      archiveId?: string;
      principal?: { id: string; tenantId: string };
    };
    if (!payload.archiveId || !payload.principal?.tenantId) {
      return { cancelled: true };
    }
    return invokeArchiveJob(workerHooks, config, sql, jobId, {
      schemaVersion: 1,
      archiveId: payload.archiveId,
      principal: payload.principal,
    });
  }
  if (jobId && !SYSTEM_JOB_TYPES.has(data.type)) {
    await touchJobRow(sql, jobId, {
      state: 'running',
      attempts: attemptCount(job),
    });
  }
  const storage = await openStorage(config.storage);
  try {
    if (data.type === 'describe') {
      if (await fileIsTrashed(sql, data.fileId)) {
        if (jobId) await touchJobRow(sql, jobId, { state: 'cancelled' });
        return { skipped: true, reason: 'trashed' };
      }
      const described = await runAssetDescription(
        sql,
        storage,
        config,
        data.fileId,
        {
          allowOriginal: data.payload.allowOriginal === true,
          ...(jobId ? { jobId } : {}),
        },
      );
      // `done`/`failed` already finished the job row with the description's
      // file update and event; `skipped` (nothing to describe) succeeds here.
      if (jobId && described.outcome === 'skipped') {
        await touchJobRow(sql, jobId, { state: 'succeeded' });
      }
      return {
        described: described.outcome === 'done',
        outcome: described.outcome,
      };
    }
    if (data.type === 'retention') {
      const payload = data.payload as { dryRun?: boolean };
      const dryRun = Boolean(payload.dryRun);
      // One span per scheduled sweep; `filevora.count` = files affected.
      return await telemetryFor(config).span(
        'filevora.retention.sweep',
        {},
        async (span) => {
          const report = await runRetentionSweep(
            sql,
            storage,
            config,
            dryRun,
            workerHooks,
          );
          const items = (report as { items?: unknown }).items;
          if (Array.isArray(items))
            span.set({ 'filevora.count': items.length });
          return report;
        },
      );
    }
    if (data.type === 'bulk') {
      const payload = data.payload as {
        schemaVersion?: number;
        bulkId?: string;
        principal?: { id: string; tenantId: string };
        deniedFileIds?: string[];
      };
      if (!payload.bulkId || !payload.principal?.tenantId) {
        if (jobId) await touchJobRow(sql, jobId, { state: 'succeeded' });
        return { skipped: true };
      }
      return invokeBulkJob(workerHooks, config, sql, jobId, {
        schemaVersion: 1,
        bulkId: payload.bulkId,
        principal: payload.principal,
        ...(payload.deniedFileIds
          ? { deniedFileIds: payload.deniedFileIds }
          : {}),
      });
    }
    if (data.type === 'archive') {
      const payload = data.payload as {
        schemaVersion?: number;
        archiveId?: string;
        principal?: { id: string; tenantId: string };
      };
      if (!payload.archiveId || !payload.principal?.tenantId) {
        if (jobId) await touchJobRow(sql, jobId, { state: 'succeeded' });
        return { skipped: true };
      }
      return invokeArchiveJob(workerHooks, config, sql, jobId, {
        schemaVersion: 1,
        archiveId: payload.archiveId,
        principal: payload.principal,
      });
    }
    if (data.type === 'webhook') {
      const payload = data.payload as {
        url?: string;
        secret?: string;
        event?: string;
        body?: string;
      };
      if (!payload.url || !payload.secret || !payload.body) {
        if (jobId) await touchJobRow(sql, jobId, { state: 'succeeded' });
        return { delivered: false };
      }
      try {
        await postWebhook({
          url: payload.url,
          secret: payload.secret,
          event: payload.event ?? 'processing.completed',
          body: payload.body,
          config,
        });
      } catch (error) {
        if (jobId) {
          const made = attemptCount(job);
          const unrecoverable =
            error instanceof Error && error.name === 'UnrecoverableError';
          const terminal = unrecoverable || made >= (job.opts.attempts ?? 1);
          const raw =
            error instanceof Error ? error.message : 'Webhook delivery failed.';
          telemetryFor(config).setAttributes({
            'filevora.error.code': isFileSdkError(error)
              ? error.code
              : 'WEBHOOK_DELIVERY_FAILED',
          });
          await touchJobRow(sql, jobId, {
            state: terminal ? 'failed' : 'queued',
            attempts: made,
            errorCode: isFileSdkError(error)
              ? error.code
              : 'WEBHOOK_DELIVERY_FAILED',
            // Never echo the target URL: it can carry credentials.
            errorMessage: raw.split(payload.url).join('[webhook-url]'),
            ...(terminal ? {} : { finishedAt: null }),
          });
        }
        throw error;
      }
      if (jobId) await touchJobRow(sql, jobId, { state: 'succeeded' });
      return { delivered: true };
    }
    if (data.schemaVersion > JOB_SCHEMA_VERSION)
      throw fail('JOB_VERSION_UNSUPPORTED');
    const signal = new AbortController().signal;
    const payload = data.payload as {
      delayMs?: number;
      transforms?: MediaTransform[];
    };
    if (data.type === 'test.hold') {
      if (config.env !== 'test') {
        throw fail('INVALID_RECIPE', {
          message: 'test.hold is only available when env is test.',
        });
      }
      if (await fileIsTrashed(sql, data.fileId)) {
        return { skipped: true, reason: 'trashed' };
      }
      await sql.run(
        `UPDATE files SET processing_state = 'processing', updated_at = ? WHERE id = ?`,
        [new Date().toISOString(), data.fileId],
      );
      await delay(Math.min(payload.delayMs ?? 0, 10_000), signal);
      if (await fileIsTrashed(sql, data.fileId)) {
        return { skipped: true, reason: 'trashed' };
      }
      await commitTerminal(sql, config, data, 'processing.completed', jobId, {
        fileUpdate: async () => {
          await sql.run(
            `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ?`,
            [new Date().toISOString(), data.fileId],
          );
        },
      });
      return { held: true };
    }
    const file = await sql.get<{
      id: string;
      tenant_id: string;
      detected_mime: string | null;
      original_object_key: string | null;
      preset: string | null;
      trashed_at: string | null;
      content_id: string | null;
    }>(
      `SELECT id, tenant_id, detected_mime, original_object_key, preset, trashed_at, content_id
       FROM files WHERE id = ?`,
      [data.fileId],
    );
    if (!file) throw fail('NOT_FOUND');
    telemetryFor(config).setAttributes({
      'filevora.file.kind': fileKindOf(file.detected_mime),
    });
    // Trash cancels queue jobs; skip any race where the worker already claimed work.
    if (file.trashed_at) {
      return { skipped: true, reason: 'trashed' };
    }
    await sql.run(
      `UPDATE files SET processing_state = 'processing', updated_at = ? WHERE id = ?`,
      [new Date().toISOString(), data.fileId],
    );
    if (data.type === 'pdf.merge') {
      const sourceIds = Array.isArray(data.payload.sourceIds)
        ? data.payload.sourceIds.filter(
            (item): item is string => typeof item === 'string',
          )
        : [];
      const parts: Uint8Array[] = [];
      for (const sourceId of sourceIds) {
        const source = await sql.get<{
          tenant_id: string;
          original_object_key: string | null;
        }>('SELECT tenant_id, original_object_key FROM files WHERE id = ?', [
          sourceId,
        ]);
        if (
          !source?.original_object_key ||
          source.tenant_id !== data.tenantId
        ) {
          throw fail('NOT_FOUND');
        }
        parts.push(
          Buffer.from(
            await readAll(await storage.getObject(source.original_object_key)),
          ),
        );
      }
      const merged = await mergePdfBuffers(parts);
      if (await fileIsTrashed(sql, data.fileId)) {
        return { skipped: true, reason: 'trashed' };
      }
      const key = assetObjectKey(data.tenantId, data.fileId, 'original', 'pdf');
      await storage.putObject({
        key,
        body: merged,
        contentType: 'application/pdf',
      });
      const mergeQuota = quotaFromJobPayload(
        data.payload,
        config.defaults.tenantQuotaBytes,
      );
      const mergeOwner =
        typeof data.payload.ownerId === 'string'
          ? data.payload.ownerId
          : data.tenantId;
      await sql.transaction(async () => {
        await assertQuotaLimits(sql, mergeQuota, {
          tenantId: data.tenantId,
          ownerId: mergeOwner,
          incomingBytes: merged.byteLength,
          excludeFileId: data.fileId,
        });
        await sql.run(
          `UPDATE files SET bytes = ?, checksum = ?, original_object_key = ?, upload_state = 'verified', processing_state = 'ready', updated_at = ? WHERE id = ? AND trashed_at IS NULL`,
          [merged.byteLength, sha256(merged), key, nowIso(), data.fileId],
        );
      });
      if (await fileIsTrashed(sql, data.fileId)) {
        return { skipped: true, reason: 'trashed' };
      }
      await ensureDescription(sql, storage, config, data.fileId);
      await notifyTerminal(sql, config, data, 'processing.completed', jobId);
      return { assetId: data.fileId, processingState: 'ready' };
    }
    if (data.type === 'pdf.split') {
      const source = await sql.get<{
        tenant_id: string;
        original_object_key: string | null;
      }>('SELECT tenant_id, original_object_key FROM files WHERE id = ?', [
        data.fileId,
      ]);
      if (!source?.original_object_key || source.tenant_id !== data.tenantId) {
        throw fail('NOT_FOUND');
      }
      const outputs = Array.isArray(data.payload.outputs)
        ? data.payload.outputs
        : [];
      const ranges = outputs.map((item) => {
        const record = item as { pages?: unknown };
        return Array.isArray(record.pages)
          ? record.pages.filter(
              (page): page is number => typeof page === 'number',
            )
          : [];
      });
      const pieces = await splitPdfBuffer(
        Buffer.from(
          await readAll(await storage.getObject(source.original_object_key)),
        ),
        ranges,
      );
      if (await fileIsTrashed(sql, data.fileId)) {
        return { skipped: true, reason: 'trashed' };
      }
      const splitQuota = quotaFromJobPayload(
        data.payload,
        config.defaults.tenantQuotaBytes,
      );
      const splitOwner =
        typeof data.payload.ownerId === 'string'
          ? data.payload.ownerId
          : data.tenantId;
      for (let index = 0; index < pieces.length; index += 1) {
        const piece = pieces[index];
        const target = outputs[index] as { assetId?: string } | undefined;
        if (!piece || !target?.assetId) continue;
        const key = assetObjectKey(
          data.tenantId,
          target.assetId,
          'original',
          'pdf',
        );
        await storage.putObject({
          key,
          body: piece,
          contentType: 'application/pdf',
        });
        await sql.transaction(async () => {
          await assertQuotaLimits(sql, splitQuota, {
            tenantId: data.tenantId,
            ownerId: splitOwner,
            incomingBytes: piece.byteLength,
            excludeFileId: target.assetId,
          });
          await sql.run(
            `UPDATE files SET bytes = ?, checksum = ?, original_object_key = ?, upload_state = 'verified', processing_state = 'ready', updated_at = ? WHERE id = ? AND tenant_id = ?`,
            [
              piece.byteLength,
              sha256(piece),
              key,
              nowIso(),
              target.assetId,
              data.tenantId,
            ],
          );
        });
        await ensureDescription(sql, storage, config, target.assetId);
      }
      if (await fileIsTrashed(sql, data.fileId)) {
        return { skipped: true, reason: 'trashed' };
      }
      await commitTerminal(sql, config, data, 'processing.completed', jobId, {
        fileUpdate: async () => {
          await sql.run(
            `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ? AND trashed_at IS NULL`,
            [nowIso(), data.fileId],
          );
        },
      });
      return { assetIds: outputs, processingState: 'ready' };
    }
    const paths = {
      ffmpeg: config.processing.ffmpegPath,
      ffprobe: config.processing.ffprobePath,
    };
    const limits = {
      timeoutMs: config.queue.timeoutSeconds * 1000,
      maxDurationSeconds: config.processing.videoMaxDurationSeconds,
      maxHeight: config.processing.videoMaxOutputHeight,
      thumbnailWidth: config.defaults.thumbnailWidth,
    };
    const onlyFailed = data.payload.onlyFailed !== false;
    const hooks = {
      jobId: job.id ?? data.fileId,
      signal,
      onVariant: async (name: string) => {
        if (name !== 'optimized') return;
        await enqueueAssetDescription(sql, storage, config, data.fileId).catch(
          () => undefined,
        );
      },
    };
    {
      if (await fileIsTrashed(sql, data.fileId)) {
        return { skipped: true, reason: 'trashed' };
      }
      if (data.type === HLS_JOB_TYPE) {
        return await runHlsJob(sql, storage, config, job, file);
      }
      if (data.type === 'recipe') {
        const names = await publishRecipe(
          sql,
          storage,
          file,
          payload.transforms ?? [],
          paths,
          limits,
          hooks,
          onlyFailed,
        );
        if (await fileIsTrashed(sql, data.fileId)) {
          return { skipped: true, reason: 'trashed' };
        }
        await ensureDescription(sql, storage, config, data.fileId);
        await notifyTerminal(sql, config, data, 'processing.completed', jobId);
        return { variants: names, processingState: 'ready' };
      }
      if (data.type === 'transform') {
        const jobPayload = data.payload as {
          sourceFileId?: string;
          sourceKey?: string;
          mime?: string;
          operations?: FileTransformOperation[];
          ownerId?: string;
        };
        const transformQuota = quotaFromJobPayload(
          data.payload,
          config.defaults.tenantQuotaBytes,
        );
        await applyAssetTransform({
          sql,
          storage,
          ffmpeg: config.processing.ffmpegPath,
          ffprobe: config.processing.ffprobePath,
          timeoutMs: config.queue.timeoutSeconds * 1000,
          jobId: job.id ?? data.fileId,
          sourceId: jobPayload.sourceFileId ?? data.fileId,
          targetId: data.fileId,
          tenantId: data.tenantId,
          mime: jobPayload.mime ?? file.detected_mime ?? '',
          sourceKey: jobPayload.sourceKey ?? file.original_object_key ?? '',
          operations: jobPayload.operations ?? [],
          exif: config.safety.exif,
          ...(config.safety.scanner ? { scanner: config.safety.scanner } : {}),
          quota: transformQuota,
          ownerId:
            typeof jobPayload.ownerId === 'string'
              ? jobPayload.ownerId
              : data.tenantId,
        });
        if (await fileIsTrashed(sql, data.fileId)) {
          return { skipped: true, reason: 'trashed' };
        }
        await ensureDescription(sql, storage, config, data.fileId);
        await republishTransformedImage(sql, storage, config, data.fileId, {
          ffmpeg: paths.ffmpeg,
          ffprobe: paths.ffprobe,
          timeoutMs: limits.timeoutMs,
          thumbnailWidth: limits.thumbnailWidth,
        });
        await notifyTerminal(sql, config, data, 'transform.completed', jobId);
        return { variants: ['_original'], processingState: 'ready' };
      }
      if (data.type === 'preset') {
        if (
          data.payload.smartCropOnly === true &&
          data.payload.placeholdersOnly === true
        ) {
          throw fail('INVALID_CONFIG', {
            message: 'smartCropOnly cannot be combined with placeholdersOnly.',
          });
        }
        if (data.payload.smartCropOnly === true) {
          const { publishSmartCropOnly } =
            await import('../smart-crop/only.js');
          const names = await publishSmartCropOnly({
            sql,
            storage,
            config,
            file,
            onlyFailed,
          });
          if (await fileIsTrashed(sql, data.fileId)) {
            return { skipped: true, reason: 'trashed' };
          }
          await sql.run(
            `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ? AND trashed_at IS NULL`,
            [nowIso(), data.fileId],
          );
          await notifyTerminal(
            sql,
            config,
            data,
            'processing.completed',
            jobId,
          );
          return { variants: names, processingState: 'ready' };
        }
        if (data.payload.placeholdersOnly === true) {
          const { backfillPlaceholderForFile } =
            await import('../placeholders/backfill.js');
          await backfillPlaceholderForFile({
            sql,
            storage,
            config,
            file,
            paths,
            timeoutMs: limits.timeoutMs,
          }).catch(() => undefined);
          if (await fileIsTrashed(sql, data.fileId)) {
            return { skipped: true, reason: 'trashed' };
          }
          await notifyTerminal(
            sql,
            config,
            data,
            'processing.completed',
            jobId,
          );
          return { variants: [], processingState: 'ready' };
        }
        await ensureContentPlaceholder({
          sql,
          storage,
          config,
          file,
          paths,
          timeoutMs: limits.timeoutMs,
        }).catch(() => undefined);
        const requested =
          typeof data.payload.preset === 'string'
            ? data.payload.preset
            : file.preset || 'web-optimized';
        const named =
          hlsPresetFromPayload(requested, data.payload.outputs) ??
          framePresetFromPayload(requested, data.payload.outputs) ??
          pdfStillPresetFromPayload(requested, data.payload.outputs) ??
          audioToolPresetFromPayload(requested, data.payload.outputs) ??
          findPreset(
            requested,
            config.presets,
            config.defaults.thumbnailWidth,
          ) ??
          // Reprocess after a lone video.hls transform (no outputs on the job).
          (data.payload.outputs === undefined
            ? hlsTransformPresetDefaults(requested)
            : undefined);
        if (!named) {
          throw fail('TRANSFORM_REJECTED', {
            message: `Unknown preset "${requested}".`,
            context: {
              field: 'preset',
              reason: `Unknown preset "${requested}".`,
            },
          });
        }
        if (named.name === 'media-library') {
          const names = await publishMediaLibrary(
            sql,
            storage,
            file,
            paths,
            {
              timeoutMs: limits.timeoutMs,
              maxPixels: config.processing.imageMaxPixels,
            },
            onlyFailed,
            config,
            smartCropRunOptions(
              config.smartCrop,
              'media-library',
              config.descriptions.enabled,
            ),
          );
          if (await fileIsTrashed(sql, data.fileId)) {
            return { skipped: true, reason: 'trashed' };
          }
          await ensureDescription(sql, storage, config, data.fileId);
          await notifyTerminal(
            sql,
            config,
            data,
            'processing.completed',
            jobId,
          );
          return { variants: names, processingState: 'ready' };
        }
        if (named.delivery !== 'legacy') {
          const names = await publishNamedPreset({
            sql,
            storage,
            file,
            preset: named,
            exif: config.safety.exif,
            ffmpeg: paths.ffmpeg,
            ffprobe: paths.ffprobe,
            timeoutMs: limits.timeoutMs,
            jobId: job.id ?? data.fileId,
            maxPixels: config.processing.imageMaxPixels,
            maxHeight: limits.maxHeight,
            onlyFailed,
            ...(signal ? { signal } : {}),
            hls: config.hls,
            maxDurationSeconds: limits.maxDurationSeconds,
            tempDir: config.processing.tempDir,
            placeholders: config,
          });
          if (await fileIsTrashed(sql, data.fileId)) {
            return { skipped: true, reason: 'trashed' };
          }
          await ensureDescription(sql, storage, config, data.fileId);
          await notifyTerminal(
            sql,
            config,
            data,
            'processing.completed',
            jobId,
          );
          return { variants: names, processingState: 'ready' };
        }
        if (file.detected_mime?.startsWith('image/')) {
          const names = await publishImagePreset(
            sql,
            storage,
            file,
            config.processing.imageMaxPixels,
            config.safety.exif,
            config.defaults.thumbnailWidth,
            async (name) => {
              if (name !== 'optimized') return;
              await enqueueAssetDescription(
                sql,
                storage,
                config,
                data.fileId,
              ).catch(() => undefined);
            },
            onlyFailed,
            config,
            smartCropRunOptions(
              config.smartCrop,
              'web-optimized',
              config.descriptions.enabled,
            ),
          );
          if (await fileIsTrashed(sql, data.fileId)) {
            return { skipped: true, reason: 'trashed' };
          }
          await ensureDescription(sql, storage, config, data.fileId);
          await notifyTerminal(
            sql,
            config,
            data,
            'processing.completed',
            jobId,
          );
          return { variants: names, processingState: 'ready' };
        }
        if (file.detected_mime?.startsWith('video/')) {
          const names = await publishVideoPreset(
            sql,
            storage,
            file,
            paths,
            limits,
            hooks,
            onlyFailed,
          );
          if (await fileIsTrashed(sql, data.fileId)) {
            return { skipped: true, reason: 'trashed' };
          }
          await ensureDescription(sql, storage, config, data.fileId);
          await notifyTerminal(
            sql,
            config,
            data,
            'processing.completed',
            jobId,
          );
          return { variants: names, processingState: 'ready' };
        }
        if (file.detected_mime?.startsWith('audio/')) {
          const names = await publishAudioPreset(
            sql,
            storage,
            file,
            paths,
            limits,
            hooks,
            onlyFailed,
          );
          if (await fileIsTrashed(sql, data.fileId)) {
            return { skipped: true, reason: 'trashed' };
          }
          await ensureDescription(sql, storage, config, data.fileId);
          await notifyTerminal(
            sql,
            config,
            data,
            'processing.completed',
            jobId,
          );
          return { variants: names, processingState: 'ready' };
        }
        throw fail('PROCESSOR_UNAVAILABLE', {
          message: 'No processor is registered for this file type.',
        });
      }
      throw fail('INVALID_RECIPE', {
        message: `Unknown job type ${data.type}.`,
      });
    }
  } catch (error) {
    if (
      data.type === 'retention' ||
      data.type === 'webhook' ||
      data.type === 'bulk' ||
      data.type === 'archive'
    )
      throw error;
    if (data.type === 'describe') {
      // Description failures are recorded by runAssetDescription; anything
      // that escapes it fails the job row but never the file's processing.
      telemetryFor(config).setAttributes({
        'filevora.error.code': isFileSdkError(error)
          ? error.code
          : 'DESCRIPTION_FAILED',
      });
      if (jobId) {
        await touchJobRow(sql, jobId, {
          state: 'failed',
          attempts: attemptCount(job),
          errorCode: isFileSdkError(error) ? error.code : 'DESCRIPTION_FAILED',
          errorMessage:
            error instanceof Error ? error.message : 'The description failed.',
        });
      }
      throw error;
    }
    return await handleJobFailure(sql, job, config, error);
  } finally {
    await storage.close?.();
  }
}

/**
 * A processing job threw. Retryable errors with attempts left schedule a retry
 * (`queued`); anything else commits the final failure (file, job, events) in
 * one transaction. Rethrows so BullMQ records the attempt.
 */
async function handleJobFailure(
  sql: Sql,
  job: RunnableJob,
  config: ResolvedConfig,
  error: unknown,
): Promise<Record<string, unknown>> {
  const data = job.data;
  const jobId = job.id;
  const { touchJobRow } = await import('../jobs/store.js');
  // Trash cancel/stop can surface as a failed job; do not overwrite the
  // trash-interrupt queued state or emit processing.failed while trashed.
  if (await fileIsTrashed(sql, data.fileId)) {
    if (jobId) await touchJobRow(sql, jobId, { state: 'cancelled' });
    return { skipped: true, reason: 'trashed' };
  }
  // `cancelJob` already wrote the cancelled job row and the file state, then
  // stopped FFmpeg: the error is the cancel itself, not a failure to record
  // (the row was `running` when this attempt started, so only a cancel can
  // have made it `cancelled`).
  if (jobId && (await jobCancelled(sql, jobId))) {
    return { cancelled: true };
  }
  const sdk = isFileSdkError(error)
    ? error
    : fail('FFMPEG_FAILED', { message: 'The job failed.' });
  // The rethrown error below is a plain Error: the job span takes its
  // `error.type` from this code (never the message).
  const tel = telemetryFor(config);
  tel.setAttributes({ 'filevora.error.code': sdk.code });
  // Merge, split, and transform outputs checked against the quota snapshot
  // in the job payload (D17, mode `transform`).
  if (tel.metering) {
    const source = quotaRejectionSource(
      sdk,
      quotaFromJobPayload(data.payload, config.defaults.tenantQuotaBytes),
    );
    if (source) {
      tel.count('filevora.quota.rejections', 1, {
        'filevora.upload.mode': 'transform',
        'filevora.quota.source': source,
        'filevora.tenant.id': data.tenantId,
      });
    }
  }
  const attempts = job.opts.attempts ?? 1;
  const made = attemptCount(job);
  const terminal = !sdk.retryable || made >= attempts;
  if (!terminal) {
    // Retry scheduled: BullMQ re-runs the job after backoff.
    if (jobId) {
      await touchJobRow(sql, jobId, {
        state: 'queued',
        attempts: made,
        errorCode: sdk.code,
        errorMessage: sdk.message,
        finishedAt: null,
      });
    }
  } else {
    const malware =
      sdk.code === 'MALWARE_DETECTED' || sdk.code === 'MALWARE_SCAN_FAILED';
    await commitTerminal(sql, config, data, 'processing.failed', jobId, {
      fileUpdate: async () => {
        if (data.type === 'pdf.split') {
          // The source PDF is untouched by a failed split: put it back to
          // ready and fail the output files that never received bytes.
          await sql.run(
            `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ? AND processing_state = 'processing'`,
            [new Date().toISOString(), data.fileId],
          );
          const outputs = Array.isArray(data.payload.outputs)
            ? data.payload.outputs
            : [];
          for (const output of outputs) {
            const assetId = (output as { assetId?: unknown }).assetId;
            if (typeof assetId !== 'string') continue;
            await sql.run(
              `UPDATE files SET processing_state = 'failed', updated_at = ? WHERE id = ? AND tenant_id = ? AND processing_state <> 'ready'`,
              [new Date().toISOString(), assetId, data.tenantId],
            );
          }
          return;
        }
        if (data.type === HLS_JOB_TYPE) {
          // The previous package and the file's other versions stay.
          await sql.run(
            `UPDATE files SET processing_state = ?, updated_at = ? WHERE id = ?`,
            [
              await stateAfterHlsStop(sql, data.fileId),
              new Date().toISOString(),
              data.fileId,
            ],
          );
          return;
        }
        await sql.run(
          malware
            ? `UPDATE files SET processing_state = ?, metadata_json = ?, updated_at = ? WHERE id = ?`
            : `UPDATE files SET processing_state = 'failed', updated_at = ? WHERE id = ?`,
          malware
            ? [
                sdk.code === 'MALWARE_DETECTED' ? 'quarantined' : 'failed',
                JSON.stringify({ filevoraSafetyError: sdk.code }),
                new Date().toISOString(),
                data.fileId,
              ]
            : [new Date().toISOString(), data.fileId],
        );
      },
      jobPatch: {
        state: 'failed',
        attempts: made,
        errorCode: sdk.code,
        errorMessage: sdk.message,
      },
      jobFailed: {
        jobType: data.type,
        errorCode: sdk.code,
        errorMessage: sdk.message,
      },
    });
  }
  const wrapped = new Error(`${sdk.code}: ${sdk.message}`);
  if (!sdk.retryable) wrapped.name = 'UnrecoverableError';
  throw wrapped;
}

type JobPatch = Parameters<typeof import('../jobs/store.js').updateJobRow>[2];

/**
 * Commit a job's terminal state in one SQL transaction (ADR 0035 outbox):
 * the optional file-row update, the `filevora_jobs` row, the lifecycle event,
 * and (on final failure) `job.failed`. A rollback leaves none of them; a
 * commit always has its events. Webhook enqueue, the long-poll wake, and cache
 * invalidation run after commit and are best-effort.
 *
 * A failure of the transaction itself never crashes the job: it is reported
 * as a process warning and reconciliation repairs the job row (`lost`).
 */
async function commitTerminal(
  sql: Sql,
  config: ResolvedConfig,
  data: ProcessingJobData,
  event: WebhookEventName,
  jobId: string | undefined,
  options: {
    fileUpdate?: () => Promise<void>;
    jobPatch?: JobPatch;
    jobFailed?: { jobType: string; errorCode: string; errorMessage: string };
  } = {},
): Promise<boolean> {
  const { updateJobRow } = await import('../jobs/store.js');
  const {
    recordAssetEvent,
    recordSystemEventRow,
    deliverRecordedEvent,
    publishCommittedWake,
  } = await import('../webhooks/notify.js');
  type Recorded = Awaited<ReturnType<typeof recordAssetEvent>>;
  const recorded: Recorded[] = [];
  try {
    await sql.transaction(async () => {
      if (options.fileUpdate) await options.fileUpdate();
      if (jobId) {
        await updateJobRow(
          sql,
          jobId,
          options.jobPatch ?? {
            state: event.endsWith('.failed') ? 'failed' : 'succeeded',
          },
        );
      }
      recorded.push(
        await recordAssetEvent(sql, config, data, event, { deferWake: true }),
      );
      if (jobId && options.jobFailed) {
        recorded.push(
          await recordSystemEventRow(sql, config, {
            tenantId: data.tenantId,
            fileId: data.fileId,
            type: 'job.failed',
            payload: { jobId, ...options.jobFailed },
            actor: 'system',
            webhook: true,
            deferWake: true,
          }),
        );
      }
    });
  } catch (error) {
    reportWriteFailure('terminal job state', error, config);
    return false;
  }
  if (recorded.length > 0) await publishCommittedWake(config, data.tenantId);
  for (const entry of recorded) await deliverRecordedEvent(sql, config, entry);
  await invalidateDeliveryCache(data.tenantId, data.fileId);
  await invalidateUsageCache(data.tenantId, queueScope(config));
  return true;
}

/** Success/failure notification after the processor stored the file row. */
async function notifyTerminal(
  sql: Sql,
  config: ResolvedConfig,
  data: ProcessingJobData,
  event: WebhookEventName,
  jobId?: string,
): Promise<void> {
  await commitTerminal(sql, config, data, event, jobId);
}

/**
 * The SDK has no logger; a worker DB write failure surfaces as a process
 * warning (never with connection strings or secrets) instead of a crash.
 */
function reportWriteFailure(
  what: string,
  error: unknown,
  config: ResolvedConfig,
): void {
  if (config.env === 'test') return;
  const detail = error instanceof Error ? error.message : String(error);
  process.emitWarning(
    `Filevora could not write the ${what}; reconciliation will repair it. ${redactString(detail)}`,
    { code: 'FILEVORA_JOB_WRITE_FAILED' },
  );
}

/**
 * Start the description once an asset is finished, in every processing path. It does nothing
 * when none was requested or one is already running or finished, and it never throws: a
 * description problem must not fail or change the job.
 */
async function ensureDescription(
  sql: Sql,
  storage: StorageDriver,
  config: ResolvedConfig,
  fileId: string,
): Promise<void> {
  await enqueueAssetDescription(sql, storage, config, fileId, {
    allowOriginal: true,
  }).catch(() => undefined);
}

/**
 * @experimental Job type `hls` (ADR 0030): encode and publish one HLS package
 * next to the file's other versions. Progress goes to the same Redis hash as
 * every processing job (SSE and polling), at most every 2% or 2 s. Cancel and
 * trash stop FFmpeg through the recorded pid; the publish is also aborted and
 * re-checks the job row inside its switch transaction, so a package finished
 * after a cancel never replaces the previous one.
 */
async function runHlsJob(
  sql: Sql,
  storage: StorageDriver,
  config: ResolvedConfig,
  job: RunnableJob,
  file: {
    id: string;
    tenant_id: string;
    detected_mime: string | null;
    original_object_key: string | null;
    preset: string | null;
  },
): Promise<Record<string, unknown>> {
  const data = job.data;
  const jobId = job.id;
  const runner = jobId ?? data.fileId;
  if (!file.detected_mime?.startsWith('video/')) {
    throw fail('HLS_UNSUPPORTED_SOURCE', {
      message: 'HLS output needs a video file.',
    });
  }
  // Payloads come from Redis and the database: validated again here.
  const { recipeId, options } = hlsJobOptions(
    data.payload,
    file.preset,
    config.presets,
  );
  const started = Date.now();
  let lastRatio = -1;
  let lastAt = 0;
  // Writes run one after another, so readers never see a ratio go back.
  let writes: Promise<void> = Promise.resolve();
  const record = (ratio: number) => {
    writes = writes
      .then(() => recordProcessingProgress(data.fileId, ratio, started))
      .catch(() => undefined);
    return writes;
  };
  const onProgress = (ratio: number) => {
    const now = Date.now();
    if (ratio < 1 && ratio - lastRatio < 0.02 && now - lastAt < 2000) return;
    lastRatio = ratio;
    lastAt = now;
    void record(ratio);
  };
  // A reprocess must not show the previous run's 100%.
  await record(0);
  const stopped = async (): Promise<boolean> =>
    (jobId !== undefined && (await jobCancelled(sql, jobId))) ||
    (await fileIsTrashed(sql, data.fileId));
  const stop = new AbortController();
  const watch = setInterval(() => {
    void stopped()
      .then((yes) => {
        if (yes) stop.abort();
      })
      .catch(() => undefined);
  }, 500);
  let published: Awaited<ReturnType<typeof publishHlsPackage>>;
  try {
    published = await publishHlsPackage({
      sql,
      storage,
      file: {
        id: file.id,
        tenant_id: file.tenant_id,
        detected_mime: file.detected_mime,
        original_object_key: file.original_object_key,
      },
      options: resolveHlsOptions(options, config.hls),
      recipeId,
      ffmpeg: config.processing.ffmpegPath,
      ffprobe: config.processing.ffprobePath,
      timeoutMs: config.queue.timeoutSeconds * 1000,
      maxDurationSeconds: config.processing.videoMaxDurationSeconds,
      maxOutputHeight: config.processing.videoMaxOutputHeight,
      jobId: runner,
      signal: stop.signal,
      onlyFailed: data.payload.onlyFailed !== false,
      onProgress,
      onPid: (pid) => void recordRunnerPid(runner, pid).catch(() => undefined),
      beforeSwitch: async () => {
        if (jobId !== undefined && (await jobCancelled(sql, jobId))) {
          throw fail('CANCELLED');
        }
      },
      ...(config.processing.tempDir
        ? { tempDir: config.processing.tempDir }
        : {}),
    });
  } finally {
    clearInterval(watch);
    await writes;
    await recordRunnerPid(runner, null).catch(() => undefined);
  }
  if (await fileIsTrashed(sql, data.fileId)) {
    return { skipped: true, reason: 'trashed' };
  }
  await commitTerminal(sql, config, data, 'processing.completed', jobId, {
    fileUpdate: async () => {
      await sql.run(
        `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ? AND trashed_at IS NULL`,
        [nowIso(), data.fileId],
      );
    },
  });
  await record(1);
  await ensureDescription(sql, storage, config, data.fileId);
  return {
    variants: ['hls'],
    packageId: published.packageId,
    skipped: published.skipped,
    processingState: 'ready',
  };
}

/**
 * Image crop and resize replace the pixels, so the preset runs again in this
 * same job. Counterparts and smart rows are rewritten. Other types stay as
 * the transform left them.
 */
async function republishTransformedImage(
  sql: Sql,
  storage: StorageDriver,
  config: ResolvedConfig,
  fileId: string,
  limits: {
    ffmpeg: string;
    ffprobe: string;
    timeoutMs: number;
    thumbnailWidth: number;
  },
): Promise<void> {
  const file = await sql.get<{
    id: string;
    tenant_id: string;
    detected_mime: string | null;
    original_object_key: string | null;
    preset: string | null;
    content_id: string | null;
  }>(
    `SELECT id, tenant_id, detected_mime, original_object_key, preset, content_id
     FROM files WHERE id = ?`,
    [fileId],
  );
  if (!file?.detected_mime?.startsWith('image/')) return;
  if (!file.original_object_key) return;
  const preset = file.preset || config.defaults.preset || 'web-optimized';
  if (preset === 'media-library') {
    await publishMediaLibrary(
      sql,
      storage,
      file,
      { ffmpeg: limits.ffmpeg, ffprobe: limits.ffprobe },
      {
        timeoutMs: limits.timeoutMs,
        maxPixels: config.processing.imageMaxPixels,
      },
      false,
      config,
      smartCropRunOptions(
        config.smartCrop,
        'media-library',
        config.descriptions.enabled,
      ),
    );
    return;
  }
  await publishImagePreset(
    sql,
    storage,
    file,
    config.processing.imageMaxPixels,
    config.safety.exif,
    limits.thumbnailWidth,
    undefined,
    false,
    config,
    smartCropRunOptions(
      config.smartCrop,
      'web-optimized',
      config.descriptions.enabled,
    ),
  );
}

/** True when `cancelJob` already marked the job row cancelled. */
async function jobCancelled(sql: Sql, jobId: string): Promise<boolean> {
  const row = await sql.get<{ state: string }>(
    'SELECT state FROM filevora_jobs WHERE id = ?',
    [jobId],
  );
  return row?.state === 'cancelled';
}

/** True when the asset is soft-trashed; workers must not write variants/descriptions. */
async function fileIsTrashed(sql: Sql, fileId: string): Promise<boolean> {
  const row = await sql.get<{ trashed_at: string | null }>(
    'SELECT trashed_at FROM files WHERE id = ?',
    [fileId],
  );
  return Boolean(row?.trashed_at);
}

async function readChildOptions(): Promise<FilesOptions> {
  const configPath = process.env.FILEVORA_CONFIG_PATH;
  if (!configPath) return {};
  const { readFileSync } = await import('node:fs');
  return JSON.parse(readFileSync(configPath, 'utf8')) as FilesOptions;
}

function invokeBulkJob(
  hooks: WorkerJobHooks,
  config: ResolvedConfig,
  sql: Sql,
  jobId: string | undefined,
  payload: import('../bulk/async.js').BulkJobPayload,
): Promise<Record<string, unknown>> {
  const run = hooks.runBulkJob;
  if (!run) {
    throw fail('INVALID_CONFIG', {
      message: 'Bulk job runner is not configured on this worker.',
    });
  }
  return run(config, sql, jobId, payload);
}

function invokeArchiveJob(
  hooks: WorkerJobHooks,
  config: ResolvedConfig,
  sql: Sql,
  jobId: string | undefined,
  payload: import('../archive/async.js').ArchiveJobPayload,
): Promise<Record<string, unknown>> {
  const run = hooks.runArchiveJob;
  if (!run) {
    throw fail('INVALID_CONFIG', {
      message: 'Archive job runner is not configured on this worker.',
    });
  }
  return run(config, sql, jobId, payload);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
