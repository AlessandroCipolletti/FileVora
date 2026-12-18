import type { ErrorCategory } from '../errors/catalog.js';
import type {
  ProcessingState,
  JobState,
  JobRecordState,
  HlsVersionDetails,
  FileInfo,
  FileRecord,
} from './files.js';
import type { TransformRecipe } from './bulk.js';

export interface ProcessingJob {
  id: string;
  fileId: string;
  tenantId: string;
  type: string;
  state: JobState;
  attempts: number;
  maxAttempts: number;
  schemaVersion: number;
  errorCode: string | null;
  errorMessage: string | null;
  /**
   * Always null on public projections from 1.3.0 onward (job payloads may
   * contain webhook secrets). Kept for type compatibility.
   */
  result: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  runAfter: string;
  /** Additive 1.3 fields from the durable job row. Absent on the Redis-only fallback. */
  retryOf?: string | null;
  requestedBy?: string;
  queuedAt?: string;
  startedAt?: string | null;
  finishedAt?: string | null;
}

/** Redacted job projection for list/get/retry APIs (1.3.0). Never includes payloads. */
export interface JobSummary {
  id: string;
  fileId: string;
  tenantId: string;
  type: string;
  state: JobRecordState;
  attempts: number;
  maxAttempts: number;
  errorCode: string | null;
  errorMessage: string | null;
  retryOf: string | null;
  requestedBy: string;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  /** Present for ProcessingJob compatibility when getJob returns a JobSummary. */
  schemaVersion?: number;
  createdAt?: string;
  runAfter?: string;
  result?: null;
}

export interface RetryReport {
  dryRun: boolean;
  matched: number;
  retried: number;
  skipped: number;
  limit: number;
  jobs: JobSummary[];
  errors: Array<{ jobId: string; code: string; message: string }>;
}

/** Event-log entry (1.3.0). Payload never contains signed URLs. */
export interface FilevoraEvent {
  id: string;
  tenantId: string;
  fileId: string | null;
  type: string;
  schemaVersion: number;
  payload: Record<string, unknown>;
  actor: string;
  createdAt: string;
}

export interface EventPage {
  events: FilevoraEvent[];
  nextCursor: string | null;
}

export interface DeliveryTarget {
  url: string;
  expiresAt: string;
  mimeType: string;
  bytes: number;
  variantId?: string;
  width?: number;
  height?: number;
  durationMs?: number;
  /**
   * @experimental HLS package details, only on the `hls` version, whose `url`
   * is the master playlist URL.
   */
  hls?: HlsVersionDetails;
}

export interface DeliveryResult {
  id: string;
  /** Stable file id. Same value as `id`. */
  fileId: string;
  status: ProcessingState;
  original?: DeliveryTarget;
  variants: Record<string, DeliveryTarget>;
  /**
   * Every URL the host can use now. `_original` is present once the upload
   * is verified, including while encoding is queued, running, or failed.
   */
  versions: Record<string, DeliveryTarget>;
  info?: FileInfo;
}

export interface ProcessRequest {
  preset?: string;
  transforms?: TransformRecipe[];
  execution?: 'background' | 'inline';
}

export interface StorageCapabilities {
  driver: 's3';
  multipart: boolean;
  presignedUpload: boolean;
  presignedDownload: boolean;
  rangeReads: boolean;
}

export interface StoredObject {
  key: string;
  bytes: number;
  etag: string;
  checksum: string | null;
}

export interface ObjectMetadata {
  key: string;
  bytes: number;
  etag: string | null;
  contentType: string | null;
}

export interface PutObjectInput {
  key: string;
  body: Uint8Array | AsyncIterable<Uint8Array>;
  contentType?: string;
}

export interface MultipartInit {
  key: string;
  contentType?: string;
}

export interface MultipartUpload {
  key: string;
  uploadId: string;
}

export interface SignPartInput {
  key: string;
  uploadId: string;
  partNumber: number;
  expiresInSeconds: number;
}

export interface PutUploadPartInput {
  key: string;
  uploadId: string;
  partNumber: number;
  body: Uint8Array;
}

export interface CompleteMultipartInput {
  key: string;
  uploadId: string;
  parts: Array<{ partNumber: number; etag: string }>;
}

export interface AbortMultipartInput {
  key: string;
  uploadId: string;
}

export interface SignDownloadInput {
  key: string;
  expiresInSeconds: number;
  fileName?: string;
  contentType?: string;
}

export interface SignedUrl {
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
}

/**
 * Outcome of `StorageDriver.deleteObjects`. Missing keys count as deleted.
 */
export interface StorageBatchDeleteResult {
  /** Keys removed (or already absent). */
  deleted: number;
  /** Keys the store refused or could not reach. Messages are redacted. */
  errors: Array<{ key: string; code: string; message: string }>;
}

/**
 * S3-compatible object storage driver.
 */
export interface StorageDriver {
  capabilities(): StorageCapabilities;
  putObject(input: PutObjectInput): Promise<StoredObject>;
  getObject(key: string): Promise<ReadableStream<Uint8Array>>;
  headObject(key: string): Promise<ObjectMetadata | null>;
  deleteObject(key: string): Promise<void>;
  /**
   * Delete many keys. Implementations batch (S3: DeleteObjects, 1000 per request).
   * Never throws for per-key failures; returns them. Missing keys count as deleted.
   * Optional: when absent, Filevora deletes key by key with `deleteObject`.
   */
  deleteObjects?(keys: string[]): Promise<StorageBatchDeleteResult>;
  createMultipartUpload?(input: MultipartInit): Promise<MultipartUpload>;
  signUploadPart?(input: SignPartInput): Promise<SignedUrl>;
  /** Server-side multipart part upload (worker paths). */
  putUploadPart?(input: PutUploadPartInput): Promise<{ etag: string }>;
  signPutObject?(input: {
    key: string;
    contentType: string;
    contentLength: number;
    expiresInSeconds: number;
  }): Promise<SignedUrl>;
  completeMultipartUpload?(
    input: CompleteMultipartInput,
  ): Promise<StoredObject>;
  abortMultipartUpload?(input: AbortMultipartInput): Promise<void>;
  signDownload?(input: SignDownloadInput): Promise<SignedUrl>;
  /** Inclusive byte range. `end` is the last byte to return. */
  getObjectRange(key: string, start: number, end: number): Promise<Uint8Array>;
  /** Keys that start with `prefix`. An empty prefix lists the bucket or root. */
  list(
    prefix: string,
  ): Promise<Array<{ key: string; bytes: number; modifiedAt: string | null }>>;
  /** Absolute path when the object is already a local file. */
  localPath?(key: string): string;
  /** Release sockets and underlying client resources. */
  close?(): Promise<void>;
}

export interface ProbeResult {
  mimeType: string;
  bytes: number;
  width?: number;
  height?: number;
  durationMs?: number;
  pages?: number;
  hasText?: boolean;
  codecs?: string[];
}

export interface ProducedArtifact {
  name: string;
  mimeType: string;
  bytes: number;
  checksum: string;
  width?: number;
  height?: number;
  durationMs?: number;
  body: Uint8Array;
  metadata?: Record<string, unknown>;
}

export interface ProcessorContext {
  file: FileRecord;
  inputPath: string;
  workDir: string;
  signal: AbortSignal;
  limits: {
    maxPixels: number;
    maxDurationSeconds: number;
    maxOutputHeight: number;
    tempMaxBytes: number;
    timeoutMs: number;
  };
  onProgress?: (update: { ratio: number; message?: string }) => void;
}

export interface ValidationResult {
  ok: boolean;
  issues: string[];
}

/**
 * Trusted server plugin. Recipes are validated before `execute`.
 * Implementations must not accept shell strings.
 */
export interface ProcessorPlugin {
  id: string;
  supportedInputs: string[];
  operations: string[];
  probe(input: { path: string; mimeType: string }): Promise<ProbeResult>;
  validate(recipe: TransformRecipe): ValidationResult;
  execute(
    ctx: ProcessorContext,
    recipe: TransformRecipe,
  ): Promise<ProducedArtifact[]>;
}

export interface FileSdkErrorShape {
  code: string;
  message: string;
  category: ErrorCategory;
  retryable: boolean;
  requestId: string;
  context?: Record<string, unknown>;
}

export interface MetadataExport {
  version: number;
  exportedAt: string;
  tenantId: string;
  files: FileRecord[];
}

export interface WebhookRegistration {
  id: string;
  url: string;
  events: string[];
  createdAt: string;
}
