import type { MediaTransform } from '../processors/ffmpeg.js';
import type { ProcessingJob } from '../types/index.js';
import type { RequestContext } from './request-context.js';

export interface HostJobs {
  process(
    fileId: string,
    input: { delayMs?: number; transforms?: MediaTransform[] },
    ctx: RequestContext,
  ): Promise<ProcessingJob>;
  queueProcess(
    fileId: string,
    input: { delayMs?: number; transforms?: MediaTransform[] },
    ctx: RequestContext,
  ): Promise<ProcessingJob>;
  cancelJob(jobId: string, ctx: RequestContext): Promise<ProcessingJob>;
  stopJob(jobId: string, ctx: RequestContext): Promise<ProcessingJob>;
  listJobs(
    ctx: RequestContext,
    filter?: {
      state?:
        | import('../types/index.js').JobRecordState
        | import('../types/index.js').JobRecordState[];
      type?: string;
      fileId?: string;
      since?: string;
      limit?: number;
      cursor?: string;
    },
  ): Promise<{
    items: import('../types/index.js').JobSummary[];
    nextCursor: string | null;
  }>;
  retryJob(
    jobId: string,
    ctx: RequestContext,
  ): Promise<import('../types/index.js').JobSummary>;
  retryFailedJob(
    jobId: string,
    ctx: RequestContext,
  ): Promise<import('../types/index.js').JobSummary>;
  retryJobs(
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
    opts?: { dryRun?: boolean; limit?: number },
  ): Promise<import('../types/index.js').RetryReport>;
  retryMatchingJobs(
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
    opts: { dryRun?: boolean; limit?: number },
  ): Promise<import('../types/index.js').RetryReport>;
  reprocessFile(
    fileId: string,
    options: {
      preset?: string;
      onlyFailed?: boolean;
      describe?: boolean;
      placeholdersOnly?: boolean;
      /** Encode configured `-smart` rows and leave counterparts alone. */
      smartCropOnly?: boolean;
    },
    ctx: RequestContext,
  ): Promise<import('../types/index.js').JobSummary>;
  requeueFile(
    fileId: string,
    options: {
      preset?: string;
      onlyFailed?: boolean;
      describe?: boolean;
      placeholdersOnly?: boolean;
      /** Encode configured `-smart` rows and leave counterparts alone. */
      smartCropOnly?: boolean;
    },
    ctx: RequestContext,
  ): Promise<import('../types/index.js').JobSummary>;
  getJob(jobId: string, ctx: RequestContext): Promise<ProcessingJob>;
  readJob(jobId: string, ctx: RequestContext): Promise<ProcessingJob>;
  ensureWorker(): number;
  dispatchMarkedQueued(input: {
    id: string;
    fileId: string;
    tenantId: string;
    type: string;
    payload: Record<string, unknown>;
    maxAttempts: number;
    requestedBy?: string;
    retryOf?: string | null;
  }): Promise<void>;
  dispatchJob(input: {
    id: string;
    fileId: string;
    tenantId: string;
    type: string;
    payload: Record<string, unknown>;
    maxAttempts: number;
    requestedBy?: string;
    retryOf?: string | null;
  }): Promise<void>;
  retryLinks(
    retryOf: string,
  ): Promise<Array<Record<string, string>> | undefined>;
  enqueuePreset(
    fileId: string,
    mime: string,
    ctx: RequestContext,
  ): Promise<boolean>;
  hlsOptionsFor(
    preset: import('../presets/catalog.js').NamedPreset,
    fileId: string,
    ctx: RequestContext,
  ): Promise<import('../hls/options.js').VideoHlsOptions>;
}
