import type { ResolvedConfig } from '../../config/load.js';
import { fail, isFileSdkError } from '../../errors/error.js';
import type { Sql } from '../../metadata/sqlite.js';
import { openStorage } from '../../storage/stage.js';
import { fileKindOf } from '../../telemetry/attributes.js';
import { telemetryFor } from '../../telemetry/index.js';
import { JOB_SCHEMA_VERSION } from '../../version.js';
import { handleJobFailure } from '../job-terminal.js';
import { JOB_NOT_HANDLED, attemptCount } from '../job-state.js';
import type { RunnableJob, WorkerJobHooks } from '../job-types.js';
import { runMediaJob } from './media.js';
import { runPdfMergeJob, runPdfSplitJob } from './pdf.js';
import { earlySystemCancel, runSystemJob, runTestHoldJob } from './system.js';

export async function executeJobInner(
  sql: Sql,
  job: RunnableJob,
  config: ResolvedConfig,
  workerHooks: WorkerJobHooks = {},
): Promise<Record<string, unknown>> {
  const data = job.data;
  const jobId = job.id;
  const { touchJobRow, SYSTEM_JOB_TYPES } = await import('../../jobs/store.js');
  const early = await earlySystemCancel(sql, job, config, workerHooks);
  if (early !== JOB_NOT_HANDLED) return early;
  if (jobId && !SYSTEM_JOB_TYPES.has(data.type)) {
    await touchJobRow(sql, jobId, {
      state: 'running',
      attempts: attemptCount(job),
    });
  }
  const storage = await openStorage(config.storage);
  try {
    const system = await runSystemJob(
      sql,
      job,
      config,
      storage,
      workerHooks,
      touchJobRow,
    );
    if (system !== JOB_NOT_HANDLED) return system;
    if (data.schemaVersion > JOB_SCHEMA_VERSION)
      throw fail('JOB_VERSION_UNSUPPORTED');
    if (data.type === 'test.hold')
      return await runTestHoldJob(sql, config, job);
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
      return await runPdfMergeJob(sql, storage, config, job);
    }
    if (data.type === 'pdf.split') {
      return await runPdfSplitJob(sql, storage, config, job);
    }
    return await runMediaJob(sql, storage, config, job, file);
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
