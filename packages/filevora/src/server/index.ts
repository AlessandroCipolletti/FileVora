import {
  type CreateFilesOptions,
  type ResolvedConfig,
  resolveConfig,
} from '../config/load.js';
import type { FilesOptions } from '../config/schema.js';
import { FileService } from './service.js';

export type Files = FileService;

/**
 * Create a Filevora server instance.
 *
 * Configuration is validated immediately. A database URL, Redis, and an S3
 * bucket are required. Missing any of them throws `INVALID_CONFIG`. The
 * database and S3 client open on the first file operation, not during
 * construction, and no worker is spawned. Run `filevora worker` separately.
 *
 * A Filevora account is not used and cannot be configured here.
 *
 * @example
 * ```ts
 * import { createFiles } from 'filevora/server';
 *
 * const files = createFiles({
 *   database: { url: process.env.FILEVORA_DATABASE_URL },
 *   queue: { redisUrl: process.env.REDIS_URL },
 *   storage: {
 *     s3: {
 *       endpoint: process.env.FILEVORA_S3_ENDPOINT,
 *       region: process.env.FILEVORA_S3_REGION,
 *       bucket: process.env.FILEVORA_S3_BUCKET,
 *       accessKeyId: process.env.FILEVORA_S3_ACCESS_KEY_ID,
 *       secretAccessKey: process.env.FILEVORA_S3_SECRET_ACCESS_KEY,
 *       forcePathStyle: true,
 *     },
 *   },
 * });
 * ```
 */
export function createFiles(
  options: CreateFilesOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): Files {
  return new FileService(resolveConfig(options, env));
}

export type {
  CreateUploadInput,
  DirectUploadGrant,
  OpenedContent,
  RequestContext,
  TransformLaunch,
  TransformRequest,
  WatchProgressOptions,
} from './service.js';
export type { ListQueryInput } from './list-query.js';
export {
  fileTransformSchema,
  type FileTransform,
  type FileTransformInput,
  type FileTransformOperation,
} from '../transform/schema.js';
export type {
  BatchFileOpResult,
  DeleteFileOptions,
  DeleteFolderResult,
  EmptyTrashOptions,
  EmptyTrashReport,
  EventPage,
  FileRecord,
  SmartCropMetadata,
  FolderContents,
  FolderContentsFileItem,
  FolderContentsFolderItem,
  FolderContentsItem,
  FolderContentsVersion,
  FolderPathSegment,
  FolderRecord,
  FilevoraEvent,
  GetFileOptions,
  GetUsageOptions,
  HlsDeliveryResult,
  HlsInfo,
  HlsUrlResult,
  HlsVersionDetails,
  JobRecordState,
  JobSummary,
  PurgeExpiredTrashReport,
  PurgeFileResult,
  RetryReport,
  TrashReason,
  TrashStatsReport,
  TrashedListFilter,
  UsageByType,
  UsageQuotaBlock,
  UsageReport,
  UsageTypeBucket,
} from '../types/index.js';
export type { CreateFilesOptions, FilesOptions, ResolvedConfig };
/**
 * @experimental The `telemetry` section of `FilesOptions` (OpenTelemetry
 * traces and metrics, ADR 0037). Not covered by the 1.x semver promise.
 */
export type TelemetryOptions = NonNullable<FilesOptions['telemetry']>;
export type {
  TelemetryMeterProvider,
  TelemetryTracerProvider,
} from '../telemetry/types.js';
export {
  setDescriptionAdmit,
  type AdmitDescription,
  type DescriptionAdmission,
  type DescriptionDecision,
} from '../descriptions/admit.js';
export { redactConfig } from '../config/load.js';
export { FileSdkError, isFileSdkError } from '../errors/error.js';
export { listPresets, type PresetSummary } from '../presets/catalog.js';
export {
  signDeliveryToken,
  verifyDeliveryToken,
  type DeliveryClaims,
} from '../security/delivery.js';
export {
  verifyWebhookSignature,
  WEBHOOK_EVENT_NAMES,
  type WebhookEventName,
} from '../webhooks/deliver.js';
export type { WebhookBody } from '../webhooks/payload.js';
export type { WebhookRequest } from '../webhooks/target.js';
export { explainError, type Explainer } from '../diagnostics/explain.js';
export type { DoctorReport } from '../diagnostics/doctor.js';
export type { CleanupReport } from '../retention/cleanup.js';
export type { ProgressEvent, ProgressVersion } from '../progress/event.js';
