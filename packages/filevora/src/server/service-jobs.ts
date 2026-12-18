import type { ProcessingJob } from '../types/index.js';
import type { RequestContext } from './request-context.js';
import type { ServiceHandle } from './service-runtime.js';
import { HLS_TRANSFORM_PRESET, presetQueueAction } from '../presets/expand.js';
import { assertRecipe, type MediaTransform } from '../processors/ffmpeg.js';
import { createId, nowIso } from '../ids.js';
import { enqueueAssetDescription } from '../descriptions/queue.js';
import {
  enqueueProcessingJob,
  processingJobLive,
  queueScope,
  readProcessingJob,
  removeProcessingJob,
  stopRunner,
} from '../queue/processing-queue.js';
import { ensureEmbeddedWorker } from '../worker/supervisor.js';
import { fail } from '../errors/error.js';
import {
  findHlsOnlyPreset,
  HLS_JOB_TYPE,
  hlsJobPayload,
  hlsPresetOptions,
  lastTransformHlsOptions,
  stateAfterHlsStop,
} from '../hls/job.js';
import { readJobFailure } from './service-helpers.js';
import { readJobTraceLink } from '../queue/telemetry-links.js';

/**
 * Queue a job and, in embedded worker mode, start the child if one is not
 * already alive. `delayMs` is a test-only hold so crash recovery can be
 * observed. Image, video, audio, and PDF processors run in that worker.
 */
export async function process(
  rt: ServiceHandle,
  fileId: string,
  input: { delayMs?: number; transforms?: MediaTransform[] } = {},
  ctx: RequestContext,
): Promise<ProcessingJob> {
  return rt.traced(
    ctx,
    'process.request',
    () => ({ 'filevora.file.id': fileId }),
    () => rt.queueProcess(fileId, input, ctx),
  );
}

export async function queueProcess(
  rt: ServiceHandle,
  fileId: string,
  input: { delayMs?: number; transforms?: MediaTransform[] },
  ctx: RequestContext,
): Promise<ProcessingJob> {
  const record = await rt.readFile(fileId, ctx);
  if (input.delayMs !== undefined && rt.config.env !== 'test') {
    throw fail('INVALID_RECIPE', {
      message: 'delayMs is only available when env is test.',
    });
  }
  if (input.transforms) assertRecipe(input.transforms);
  // A file whose preset is only an HLS package re-runs it as an `hls` job.
  const hlsPreset =
    input.delayMs === undefined && !input.transforms
      ? findHlsOnlyPreset(
          record.preset || rt.config.defaults.preset,
          rt.config.presets,
        )
      : undefined;
  const type =
    input.delayMs !== undefined
      ? 'test.hold'
      : input.transforms
        ? 'recipe'
        : hlsPreset
          ? HLS_JOB_TYPE
          : 'preset';
  const now = nowIso();
  const sync = rt.config.processing.mode === 'sync';
  const jobId = sync ? `inline_${fileId}` : createId('job');
  if (!sync && (type === 'preset' || type === HLS_JOB_TYPE)) {
    // The upload's automatic preset job uses the per-file id
    // `preset_${fileId}`. While it is still queued or running, join it: its
    // worker writes the final state. Once it has finished, BullMQ keeps the
    // id for a day and would silently drop a new job under it (the file then
    // stayed `queued` forever), so the explicit re-run gets its own id.
    const uploadJob = `preset_${fileId}`;
    if (
      await processingJobLive({
        env: rt.config.env,
        redisUrl: rt.config.queue.redisUrl,
        id: uploadJob,
        scope: queueScope(rt.config),
      })
    ) {
      await (
        await rt.db()
      ).run(
        `UPDATE files SET processing_state = 'queued', updated_at = ? WHERE id = ? AND processing_state = 'none'`,
        [now, fileId],
      );
      rt.ensureWorker();
      return rt.readJob(uploadJob, ctx);
    }
  }
  await rt.dispatchMarkedQueued({
    id: jobId,
    fileId,
    tenantId: ctx.principal.tenantId,
    type,
    payload: hlsPreset
      ? hlsJobPayload({
          preset: hlsPreset.name,
          hls: await rt.hlsOptionsFor(hlsPreset, fileId, ctx),
          // Like a `preset` job: a ready package is kept.
          onlyFailed: true,
        })
      : {
          schemaVersion: 1,
          ...(input.delayMs === undefined ? {} : { delayMs: input.delayMs }),
          ...(input.transforms ? { transforms: input.transforms } : {}),
        },
    maxAttempts: rt.config.queue.maxAttempts,
    requestedBy: ctx.principal.id,
  });
  return {
    id: jobId,
    fileId,
    tenantId: ctx.principal.tenantId,
    type,
    state: rt.config.processing.mode === 'sync' ? 'succeeded' : 'queued',
    attempts: 0,
    maxAttempts: rt.config.queue.maxAttempts,
    schemaVersion: 1,
    errorCode: null,
    errorMessage: null,
    result: null,
    createdAt: now,
    updatedAt: now,
    runAfter: now,
  };
}

export async function cancelJob(
  rt: ServiceHandle,
  jobId: string,
  ctx: RequestContext,
): Promise<ProcessingJob> {
  return rt.traced(ctx, 'jobs.cancel', { 'filevora.job.id': jobId }, () =>
    rt.stopJob(jobId, ctx),
  );
}

export async function stopJob(
  rt: ServiceHandle,
  jobId: string,
  ctx: RequestContext,
): Promise<ProcessingJob> {
  const job = await rt.readJob(jobId, ctx);
  if (
    job.state === 'succeeded' ||
    job.state === 'failed' ||
    job.state === 'cancelled' ||
    job.state === 'lost'
  )
    return job;
  // The cancelled row (and the file state) is written before FFmpeg is
  // stopped, so the worker that sees FFmpeg exit finds the row cancelled
  // and never records the stop as a failure.
  const sql = await rt.db();
  const { touchJobRow, FILE_STATE_JOB_TYPES } =
    await import('../jobs/store.js');
  await sql.transaction(async () => {
    // Describe and webhook jobs do not own the file's processing state.
    if (FILE_STATE_JOB_TYPES.has(job.type)) {
      // A cancelled `hls` job leaves the file's other versions (and any
      // previous package) in place: `partially_ready` when one is ready.
      const state =
        job.type === HLS_JOB_TYPE
          ? await stateAfterHlsStop(sql, job.fileId)
          : 'failed';
      await sql.run(
        `UPDATE files SET processing_state = ?, updated_at = ? WHERE id = ?`,
        [state, nowIso(), job.fileId],
      );
    }
    await touchJobRow(sql, jobId, { state: 'cancelled' });
  });
  await stopRunner(jobId).catch(() => undefined);
  // A running job is locked by its worker and cannot be removed (BullMQ
  // throws); it was stopped through its runner and sees the cancelled row.
  await removeProcessingJob({
    env: rt.config.env,
    redisUrl: rt.config.queue.redisUrl,
    id: jobId,
    scope: queueScope(rt.config),
  }).catch((error: unknown) => {
    if (!(error instanceof Error && /\blocked\b/i.test(error.message))) {
      throw error;
    }
  });
  return rt.readJob(jobId, ctx);
}

/** List durable job rows for the caller's tenant (never includes payloads). */
export async function listJobs(
  rt: ServiceHandle,
  ctx: RequestContext,
  filter: {
    state?:
      | import('../types/index.js').JobRecordState
      | import('../types/index.js').JobRecordState[];
    type?: string;
    fileId?: string;
    since?: string;
    limit?: number;
    cursor?: string;
  } = {},
): Promise<{
  items: import('../types/index.js').JobSummary[];
  nextCursor: string | null;
}> {
  return rt.traced(ctx, 'jobs.read', {}, async () => {
    const sql = await rt.db();
    const { listJobRows } = await import('../jobs/store.js');
    // The tenant last: a stray `tenantId` in an untyped filter never wins.
    const page = await listJobRows(sql, {
      ...filter,
      tenantId: ctx.principal.tenantId,
    });
    rt.tel.setAttributes({ 'filevora.count': page.items.length });
    return page;
  });
}

/**
 * Enqueue a new job that retries a failed/cancelled/lost one (`retry_of`).
 * Does not reopen the old job.
 */
export async function retryJob(
  rt: ServiceHandle,
  jobId: string,
  ctx: RequestContext,
): Promise<import('../types/index.js').JobSummary> {
  return rt.traced(ctx, 'jobs.retry', {}, () => rt.retryFailedJob(jobId, ctx));
}

export async function retryFailedJob(
  rt: ServiceHandle,
  jobId: string,
  ctx: RequestContext,
): Promise<import('../types/index.js').JobSummary> {
  const sql = await rt.db();
  const { assertJobRetryable, planRetryJob } =
    await import('../jobs/actions.js');
  const { projectJobRow, getJobRow } = await import('../jobs/store.js');
  const { recordSystemEvent } = await import('../webhooks/notify.js');
  const row = await assertJobRetryable(sql, jobId, ctx.principal.tenantId);
  const plan = planRetryJob(row, ctx.principal.id);
  // The new job's id (the retried one is `retry_of` on the job row).
  rt.tel.setAttributes({
    'filevora.job.id': plan.newId,
    'filevora.file.id': plan.fileId,
  });
  await rt.dispatchJob({
    id: plan.newId,
    fileId: plan.fileId,
    tenantId: plan.tenantId,
    type: plan.type,
    payload: plan.payload,
    maxAttempts: plan.maxAttempts,
    requestedBy: plan.requestedBy,
    retryOf: plan.retryOf,
  });
  await recordSystemEvent(sql, rt.config, {
    tenantId: plan.tenantId,
    fileId: plan.fileId,
    type: 'job.retried',
    payload: { jobId: plan.newId, retryOf: plan.retryOf, jobType: plan.type },
    actor: ctx.principal.id,
    webhook: true,
  }).catch(() => undefined);
  const created = await getJobRow(sql, plan.newId, plan.tenantId);
  if (created) return projectJobRow(created);
  return {
    id: plan.newId,
    fileId: plan.fileId,
    tenantId: plan.tenantId,
    type: plan.type,
    state: 'queued',
    attempts: 0,
    maxAttempts: plan.maxAttempts,
    errorCode: null,
    errorMessage: null,
    retryOf: plan.retryOf,
    requestedBy: plan.requestedBy,
    queuedAt: nowIso(),
    startedAt: null,
    finishedAt: null,
    updatedAt: nowIso(),
    schemaVersion: 1,
    result: null,
  };
}

/** Bulk retry matching failed/cancelled/lost jobs (tenant-scoped). */
export async function retryJobs(
  rt: ServiceHandle,
  filter: {
    state?:
      | import('../types/index.js').JobRecordState
      | import('../types/index.js').JobRecordState[];
    type?: string;
    errorCode?: string;
    since?: string;
    fileId?: string;
  },
  ctx: RequestContext,
  opts: { dryRun?: boolean; limit?: number } = {},
): Promise<import('../types/index.js').RetryReport> {
  return rt.traced(ctx, 'jobs.retry.bulk', {}, () =>
    rt.retryMatchingJobs(filter, ctx, opts),
  );
}

export async function retryMatchingJobs(
  rt: ServiceHandle,
  filter: Parameters<ServiceHandle['retryJobs']>[0],
  ctx: RequestContext,
  opts: { dryRun?: boolean; limit?: number },
): Promise<import('../types/index.js').RetryReport> {
  const sql = await rt.db();
  const { planBulkRetry } = await import('../jobs/actions.js');
  const { recordSystemEvent } = await import('../webhooks/notify.js');
  const { report, plans } = await planBulkRetry(
    sql,
    { tenantId: ctx.principal.tenantId, ...filter },
    {
      dryRun: opts.dryRun,
      limit: opts.limit,
      requestedBy: ctx.principal.id,
    },
  );
  // Jobs retried (0 in a dry run).
  rt.tel.setAttributes({ 'filevora.count': plans.length });
  for (const plan of plans) {
    await rt.dispatchJob({
      id: plan.newId,
      fileId: plan.fileId,
      tenantId: plan.tenantId,
      type: plan.type,
      payload: plan.payload,
      maxAttempts: plan.maxAttempts,
      requestedBy: plan.requestedBy,
      retryOf: plan.retryOf,
    });
    await recordSystemEvent(sql, rt.config, {
      tenantId: plan.tenantId,
      fileId: plan.fileId,
      type: 'job.retried',
      payload: {
        jobId: plan.newId,
        retryOf: plan.retryOf,
        jobType: plan.type,
      },
      actor: ctx.principal.id,
      webhook: true,
    }).catch(() => undefined);
  }
  return report;
}

/**
 * Re-run processing for a file in failed / partially_ready / ready state.
 * Returns an already-active job when one exists for the same kind.
 */
export async function reprocessFile(
  rt: ServiceHandle,
  fileId: string,
  options: {
    preset?: string;
    onlyFailed?: boolean;
    describe?: boolean;
    placeholdersOnly?: boolean;
    /** Encode configured `-smart` rows and leave counterparts alone. */
    smartCropOnly?: boolean;
  } = {},
  ctx: RequestContext,
): Promise<import('../types/index.js').JobSummary> {
  return rt.traced(
    ctx,
    'files.reprocess',
    { 'filevora.file.id': fileId },
    async () => {
      const job = await rt.requeueFile(fileId, options, ctx);
      rt.tel.setAttributes({ 'filevora.job.id': job.id });
      return job;
    },
  );
}

export async function requeueFile(
  rt: ServiceHandle,
  fileId: string,
  options: NonNullable<Parameters<ServiceHandle['reprocessFile']>[1]>,
  ctx: RequestContext,
): Promise<import('../types/index.js').JobSummary> {
  const record = await rt.readFile(fileId, ctx);
  const state = record.processingState;
  if (state !== 'failed' && state !== 'partially_ready' && state !== 'ready') {
    throw fail('JOB_NOT_RETRYABLE', {
      message: `Cannot reprocess a file in state ${state}.`,
    });
  }
  const sql = await rt.db();
  const { findActiveJobForFile } = await import('../jobs/actions.js');
  const { projectJobRow, getJobRow } = await import('../jobs/store.js');
  const active = await findActiveJobForFile(
    sql,
    ctx.principal.tenantId,
    fileId,
    ['preset', 'recipe', HLS_JOB_TYPE],
  );
  if (active) return active;

  if (options.smartCropOnly === true && options.placeholdersOnly === true) {
    throw fail('INVALID_CONFIG', {
      message: 'smartCropOnly cannot be combined with placeholdersOnly.',
    });
  }
  if (options.smartCropOnly === true) {
    const onlyFailed = options.onlyFailed !== false;
    const jobId = createId('job');
    await rt.dispatchMarkedQueued({
      id: jobId,
      fileId,
      tenantId: ctx.principal.tenantId,
      type: 'preset',
      payload: {
        schemaVersion: 1,
        onlyFailed,
        smartCropOnly: true,
      },
      maxAttempts: rt.config.queue.maxAttempts,
      requestedBy: ctx.principal.id,
    });
    const row = await getJobRow(sql, jobId, ctx.principal.tenantId);
    if (row) return projectJobRow(row);
    return {
      id: jobId,
      fileId,
      tenantId: ctx.principal.tenantId,
      type: 'preset',
      state: rt.config.processing.mode === 'sync' ? 'succeeded' : 'queued',
      attempts: 0,
      maxAttempts: rt.config.queue.maxAttempts,
      errorCode: null,
      errorMessage: null,
      retryOf: null,
      requestedBy: ctx.principal.id,
      queuedAt: nowIso(),
      startedAt: null,
      finishedAt: rt.config.processing.mode === 'sync' ? nowIso() : null,
      updatedAt: nowIso(),
      schemaVersion: 1,
      result: null,
    };
  }

  if (options.placeholdersOnly === true) {
    if (options.preset) {
      throw fail('INVALID_CONFIG', {
        message: 'placeholdersOnly cannot be combined with preset.',
      });
    }
    const jobId = createId('job');
    await rt.dispatchMarkedQueued({
      id: jobId,
      fileId,
      tenantId: ctx.principal.tenantId,
      type: 'preset',
      payload: {
        schemaVersion: 1,
        onlyFailed: true,
        placeholdersOnly: true,
      },
      maxAttempts: rt.config.queue.maxAttempts,
      requestedBy: ctx.principal.id,
    });
    const row = await getJobRow(sql, jobId, ctx.principal.tenantId);
    if (row) return projectJobRow(row);
    return {
      id: jobId,
      fileId,
      tenantId: ctx.principal.tenantId,
      type: 'preset',
      state: rt.config.processing.mode === 'sync' ? 'succeeded' : 'queued',
      attempts: 0,
      maxAttempts: rt.config.queue.maxAttempts,
      errorCode: null,
      errorMessage: null,
      retryOf: null,
      requestedBy: ctx.principal.id,
      queuedAt: nowIso(),
      startedAt: null,
      finishedAt: rt.config.processing.mode === 'sync' ? nowIso() : null,
      updatedAt: nowIso(),
      schemaVersion: 1,
      result: null,
    };
  }

  const onlyFailed = options.onlyFailed !== false;
  // HLS-only presets (`video-hls`, a custom lone `video.hls`, or the `hls`
  // preset a `video.hls` transform left) run as an `hls` job. HLS is added
  // next to the file's versions, so an explicit HLS preset does not replace
  // the file's preset: a later plain reprocess still runs the main preset.
  const hlsPreset = findHlsOnlyPreset(
    options.preset || record.preset || rt.config.defaults.preset,
    rt.config.presets,
  );
  if (options.preset && !hlsPreset) {
    await sql.run(`UPDATE files SET preset = ?, updated_at = ? WHERE id = ?`, [
      options.preset,
      nowIso(),
      fileId,
    ]);
  }
  const jobId = createId('job');
  const jobType = hlsPreset ? HLS_JOB_TYPE : 'preset';
  await rt.dispatchMarkedQueued({
    id: jobId,
    fileId,
    tenantId: ctx.principal.tenantId,
    type: jobType,
    payload: hlsPreset
      ? hlsJobPayload({
          preset: hlsPreset.name,
          hls: await rt.hlsOptionsFor(hlsPreset, fileId, ctx),
          onlyFailed,
        })
      : {
          schemaVersion: 1,
          onlyFailed,
          ...(options.preset ? { preset: options.preset } : {}),
        },
    maxAttempts: rt.config.queue.maxAttempts,
    requestedBy: ctx.principal.id,
  });
  if (options.describe) {
    const storage = await rt.driver();
    await enqueueAssetDescription(sql, storage, rt.config, fileId, {
      retrigger: true,
      requestedBy: ctx.principal.id,
    }).catch(() => undefined);
  }
  const row = await getJobRow(sql, jobId, ctx.principal.tenantId);
  if (row) return projectJobRow(row);
  return {
    id: jobId,
    fileId,
    tenantId: ctx.principal.tenantId,
    type: jobType,
    state: rt.config.processing.mode === 'sync' ? 'succeeded' : 'queued',
    attempts: 0,
    maxAttempts: rt.config.queue.maxAttempts,
    errorCode: null,
    errorMessage: null,
    retryOf: null,
    requestedBy: ctx.principal.id,
    queuedAt: nowIso(),
    startedAt: null,
    finishedAt: rt.config.processing.mode === 'sync' ? nowIso() : null,
    updatedAt: nowIso(),
    schemaVersion: 1,
    result: null,
  };
}

export async function getJob(
  rt: ServiceHandle,
  jobId: string,
  ctx: RequestContext,
): Promise<ProcessingJob> {
  // `GET /jobs/:jobId` is `jobs.read` in the route table.
  return rt.traced(ctx, 'jobs.read', { 'filevora.job.id': jobId }, () =>
    rt.readJob(jobId, ctx),
  );
}

export async function readJob(
  rt: ServiceHandle,
  jobId: string,
  ctx: RequestContext,
): Promise<ProcessingJob> {
  const sql = await rt.db();
  const { getJobRow, projectJobRow } = await import('../jobs/store.js');
  const row = await getJobRow(sql, jobId, ctx.principal.tenantId);
  if (row) {
    const summary = projectJobRow(row);
    const apiState = summary.state === 'running' ? 'processing' : summary.state;
    return {
      id: summary.id,
      fileId: summary.fileId,
      tenantId: summary.tenantId,
      type: summary.type,
      state: apiState,
      attempts: summary.attempts,
      maxAttempts: summary.maxAttempts,
      schemaVersion: summary.schemaVersion ?? 1,
      errorCode: summary.errorCode,
      errorMessage: summary.errorMessage,
      result: null,
      createdAt: summary.queuedAt,
      updatedAt: summary.updatedAt,
      runAfter: summary.queuedAt,
      retryOf: summary.retryOf,
      requestedBy: summary.requestedBy,
      queuedAt: summary.queuedAt,
      startedAt: summary.startedAt,
      finishedAt: summary.finishedAt,
    };
  }
  const job = await readProcessingJob({
    env: rt.config.env,
    redisUrl: rt.config.queue.redisUrl,
    id: jobId,
    scope: queueScope(rt.config),
  });
  if (!job || job.data.tenantId !== ctx.principal.tenantId)
    throw fail('NOT_FOUND');
  const state = await job.getState();
  const mapped =
    state === 'active'
      ? 'processing'
      : state === 'completed'
        ? 'succeeded'
        : state === 'failed'
          ? 'failed'
          : state === 'cancelled'
            ? 'cancelled'
            : 'queued';
  const now = new Date(job.timestamp).toISOString();
  return {
    id: job.id ?? jobId,
    fileId: job.data.fileId,
    tenantId: job.data.tenantId,
    type: job.data.type,
    state: mapped,
    attempts:
      job.attemptsMade + job.stalledCounter + (state === 'active' ? 1 : 0),
    maxAttempts: job.opts.attempts ?? rt.config.queue.maxAttempts,
    schemaVersion: job.data.schemaVersion,
    errorCode:
      state === 'failed' ? readJobFailure(job.failedReason).code : null,
    errorMessage:
      state === 'failed' ? readJobFailure(job.failedReason).message : null,
    // Never return BullMQ returnvalue — webhook jobs embed secrets.
    result: null,
    createdAt: now,
    updatedAt: now,
    runAfter: now,
  };
}

export function ensureWorker(rt: ServiceHandle): number {
  const started = ensureEmbeddedWorker(rt.config);
  if (started.child) rt.worker = started.child;
  return started.pid;
}

/**
 * Dispatch a job that owns the file's processing state. The file is marked
 * `queued` before the job exists, so a worker that finishes it quickly is
 * never overwritten by a late `queued`. When nothing could be queued, the
 * previous state is put back.
 */
export async function dispatchMarkedQueued(
  rt: ServiceHandle,
  input: Parameters<ServiceHandle['dispatchJob']>[0],
): Promise<void> {
  if (rt.config.processing.mode === 'sync') {
    await rt.dispatchJob(input);
    return;
  }
  const sql = await rt.db();
  const previous = (
    await sql.get<{ processing_state: string }>(
      'SELECT processing_state FROM files WHERE id = ?',
      [input.fileId],
    )
  )?.processing_state;
  await sql.run(
    `UPDATE files SET processing_state = 'queued', updated_at = ? WHERE id = ?`,
    [nowIso(), input.fileId],
  );
  try {
    await rt.dispatchJob(input);
  } catch (error) {
    if (previous !== undefined) {
      await sql
        .run(
          `UPDATE files SET processing_state = ? WHERE id = ? AND processing_state = 'queued'`,
          [previous, input.fileId],
        )
        .catch(() => undefined);
    }
    throw error;
  }
}

/** BullMQ in every mode except test `sync`, which finishes the job before returning. */
export async function dispatchJob(
  rt: ServiceHandle,
  input: {
    id: string;
    fileId: string;
    tenantId: string;
    type: string;
    payload: Record<string, unknown>;
    maxAttempts: number;
    requestedBy?: string;
    retryOf?: string | null;
  },
): Promise<void> {
  const sql = await rt.db();
  const { insertJobRow, safeJobDescriptor, finishActiveJobRow } =
    await import('../jobs/store.js');
  await insertJobRow(sql, {
    id: input.id,
    tenantId: input.tenantId,
    fileId: input.fileId,
    type: input.type,
    maxAttempts: input.maxAttempts,
    requestedBy: input.requestedBy ?? 'system',
    retryOf: input.retryOf ?? null,
    descriptor: safeJobDescriptor(input.type, input.payload),
  }).catch(() => undefined);
  if (rt.config.processing.mode === 'sync') {
    try {
      const { executeProcessingJob } = await import('../worker/run.js');
      const { executeBulkJob } = await import('../bulk/async.js');
      const { executeArchivePrepareJob } = await import('../archive/async.js');
      const { openStorage } = await import('../storage/stage.js');
      // Inline: the job span is a child of the caller's span, no enqueue
      // span and no carrier (ADR 0037 D7).
      await executeProcessingJob(
        sql,
        {
          id: input.id,
          data: {
            fileId: input.fileId,
            tenantId: input.tenantId,
            type: input.type,
            payload: input.payload,
            schemaVersion: 1,
          },
          opts: { attempts: input.maxAttempts },
          attemptsMade: 0,
          source: 'sync',
        },
        rt.config,
        {
          runBulkJob: (cfg, s, jobId, payload) =>
            executeBulkJob(rt, s, cfg, jobId, payload),
          runArchiveJob: async (cfg, s, jobId, payload) => {
            const storage = await openStorage(cfg.storage);
            try {
              return await executeArchivePrepareJob({
                config: cfg,
                sql: s,
                storage,
                jobId,
                payload,
              });
            } finally {
              await storage.close?.();
            }
          },
        },
      );
      // The worker wrote the terminal row with its file update and event in
      // one transaction. A row still active here means that commit failed;
      // leave it for reconciliation (`lost`) exactly like the BullMQ path.
    } catch (error) {
      // The job records the failed asset before throwing. Sync mode has no
      // BullMQ retry, so a row left `queued` for a retry is final here.
      const message =
        error instanceof Error ? error.message : 'The job failed.';
      await finishActiveJobRow(sql, input.id, {
        state: 'failed',
        errorMessage: message,
      });
    }
    return;
  }
  const tel = rt.tel;
  const links =
    tel.active && input.retryOf
      ? await rt.retryLinks(input.retryOf)
      : undefined;
  await enqueueProcessingJob({
    env: rt.config.env,
    redisUrl: rt.config.queue.redisUrl,
    id: input.id,
    fileId: input.fileId,
    tenantId: input.tenantId,
    type: input.type,
    payload: input.payload,
    maxAttempts: input.maxAttempts,
    backoffMs: rt.config.queue.backoffBaseMs,
    scope: queueScope(rt.config),
    failedRetentionDays: rt.config.jobs.failedRetentionDays,
    telemetryConfig: rt.config,
    ...(links ? { links } : {}),
  });
  rt.ensureWorker();
}

/**
 * Retry link (ADR 0037 D7): the failed attempt's `traceparent`, stored by
 * the worker when that attempt's span was sampled. None when it is missing.
 */
export async function retryLinks(
  rt: ServiceHandle,
  retryOf: string,
): Promise<Array<Record<string, string>> | undefined> {
  const traceparent = await readJobTraceLink(
    {
      env: rt.config.env,
      redisUrl: rt.config.queue.redisUrl,
      scope: queueScope(rt.config),
    },
    retryOf,
  );
  return traceparent
    ? [{ traceparent, 'filevora.link.type': 'retry_of' }]
    : undefined;
}

export async function enqueuePreset(
  rt: ServiceHandle,
  fileId: string,
  mime: string,
  ctx: RequestContext,
): Promise<boolean> {
  const row = await (
    await rt.db()
  ).get<{ preset: string | null }>('SELECT preset FROM files WHERE id = ?', [
    fileId,
  ]);
  const presetName = row?.preset || rt.config.defaults.preset;
  const action = presetQueueAction(presetName, mime, rt.config.presets);
  if (action === 'skip') return false;
  await rt.queueWebhook(fileId, ctx, 'upload.completed');
  const sync = rt.config.processing.mode === 'sync';
  // An HLS-only preset (`video-hls` or a custom lone `video.hls`) runs as
  // job type `hls`. The id stays `preset_{fileId}` so joining, trash, and
  // transform keep finding the upload's job.
  const hlsPreset = findHlsOnlyPreset(presetName, rt.config.presets);
  await rt.dispatchJob({
    id: sync ? `inline_${fileId}` : `preset_${fileId}`,
    fileId,
    tenantId: ctx.principal.tenantId,
    type: hlsPreset ? HLS_JOB_TYPE : 'preset',
    payload: hlsPreset
      ? hlsJobPayload({
          preset: hlsPreset.name,
          hls: await rt.hlsOptionsFor(hlsPreset, fileId, ctx),
          onlyFailed: false,
        })
      : { schemaVersion: 1 },
    maxAttempts: rt.config.queue.maxAttempts,
    requestedBy: ctx.principal.id,
  });
  if (!sync) {
    await (
      await rt.db()
    ).run(
      `UPDATE files SET processing_state = 'queued', updated_at = ? WHERE id = ? AND processing_state = 'none'`,
      [nowIso(), fileId],
    );
  }
  return true;
}

/**
 * `video.hls` options for an `hls` job. The synthesized transform preset
 * `hls` has none of its own: reuse the newest HLS transform's options.
 */
export async function hlsOptionsFor(
  rt: ServiceHandle,
  preset: import('../presets/catalog.js').NamedPreset,
  fileId: string,
  ctx: RequestContext,
): Promise<import('../hls/options.js').VideoHlsOptions> {
  if (
    preset.name === HLS_TRANSFORM_PRESET &&
    !Object.hasOwn(rt.config.presets, HLS_TRANSFORM_PRESET)
  ) {
    return lastTransformHlsOptions(
      await rt.db(),
      ctx.principal.tenantId,
      fileId,
    ).catch(() => ({}));
  }
  return hlsPresetOptions(preset);
}
