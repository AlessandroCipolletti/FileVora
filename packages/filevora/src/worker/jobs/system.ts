import type { ResolvedConfig } from '../../config/load.js';
import { runAssetDescription } from '../../descriptions/run.js';
import { fail, isFileSdkError } from '../../errors/error.js';
import { HLS_JOB_TYPE } from '../../hls/job.js';
import type { Sql } from '../../metadata/sqlite.js';
import type { MediaTransform } from '../../processors/ffmpeg.js';
import { combinedHlsPresetNames } from '../../presets/catalog.js';
import { runCleanup } from '../../retention/cleanup.js';
import { openStorage } from '../../storage/stage.js';
import { telemetryFor } from '../../telemetry/index.js';
import { postWebhook } from '../../webhooks/deliver.js';
import { commitTerminal } from '../job-terminal.js';
import {
  JOB_NOT_HANDLED,
  type JobNotHandled,
  attemptCount,
  delay,
  fileIsTrashed,
  jobCancelled,
} from '../job-state.js';
import type { RunnableJob, TouchJobRow, WorkerJobHooks } from '../job-types.js';

type Storage = Awaited<ReturnType<typeof openStorage>>;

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
  const { cleanupExpiredArchives } = await import('../../archive/cleanup.js');
  const archiveCleanup = await cleanupExpiredArchives({
    sql,
    storage,
    dryRun,
  });
  if (!dryRun) {
    const { reconcileJobsAndEvents } = await import('../../jobs/reconcile.js');
    await reconcileJobsAndEvents({ sql, config }).catch(() => undefined);
  }
  return { ...report, ...archiveCleanup };
}

function invokeBulkJob(
  hooks: WorkerJobHooks,
  config: ResolvedConfig,
  sql: Sql,
  jobId: string | undefined,
  payload: import('../../bulk/async.js').BulkJobPayload,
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
  payload: import('../../archive/async.js').ArchiveJobPayload,
): Promise<Record<string, unknown>> {
  const run = hooks.runArchiveJob;
  if (!run) {
    throw fail('INVALID_CONFIG', {
      message: 'Archive job runner is not configured on this worker.',
    });
  }
  return run(config, sql, jobId, payload);
}

export async function earlySystemCancel(
  sql: Sql,
  job: RunnableJob,
  config: ResolvedConfig,
  workerHooks: WorkerJobHooks,
): Promise<Record<string, unknown> | JobNotHandled> {
  const data = job.data;
  const jobId = job.id;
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
  return JOB_NOT_HANDLED;
}

export async function runSystemJob(
  sql: Sql,
  job: RunnableJob,
  config: ResolvedConfig,
  storage: Storage,
  workerHooks: WorkerJobHooks,
  touchJobRow: TouchJobRow,
): Promise<Record<string, unknown> | JobNotHandled> {
  const data = job.data;
  const jobId = job.id;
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
        if (Array.isArray(items)) span.set({ 'filevora.count': items.length });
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
  return JOB_NOT_HANDLED;
}

export async function runTestHoldJob(
  sql: Sql,
  config: ResolvedConfig,
  job: RunnableJob,
): Promise<Record<string, unknown>> {
  const data = job.data;
  const jobId = job.id;
  const signal = new AbortController().signal;
  const payload = data.payload as {
    delayMs?: number;
    transforms?: MediaTransform[];
  };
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
