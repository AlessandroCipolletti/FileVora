import type { ResolvedConfig } from '../config/load.js';
import { fail, isFileSdkError } from '../errors/error.js';
import { HLS_JOB_TYPE, stateAfterHlsStop } from '../hls/job.js';
import type { Sql } from '../metadata/sqlite.js';
import type { ProcessingJobData } from '../queue/processing-queue.js';
import { queueScope } from '../queue/processing-queue.js';
import { redactString } from '../redact.js';
import { invalidateDeliveryCache } from '../security/delivery-cache.js';
import { invalidateUsageCache } from '../security/usage-cache.js';
import { quotaFromJobPayload, quotaRejectionSource } from '../server/quota.js';
import { telemetryFor } from '../telemetry/index.js';
import type { WebhookEventName } from '../webhooks/deliver.js';
import { attemptCount, fileIsTrashed, jobCancelled } from './job-state.js';
import type { RunnableJob } from './job-types.js';

/**
 * A processing job threw. Retryable errors with attempts left schedule a retry
 * (`queued`); anything else commits the final failure (file, job, events) in
 * one transaction. Rethrows so BullMQ records the attempt.
 */
export async function handleJobFailure(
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
export async function commitTerminal(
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
export async function notifyTerminal(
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
