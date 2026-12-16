import type { ErrorCategory } from '../errors/catalog.js';
import type { Placeholder } from '../placeholders/types.js';
import type { SmartCropMetadata } from '../smart-crop/types.js';

export type { Placeholder };
export type { SmartCropMetadata };

export type {
  FileTransform,
  FileTransformInput,
  FileTransformOperation,
} from '../transform/schema.js';

/** Who is calling. The host application creates this after its own authentication. */
export interface Principal {
  /** Stable user id inside the host application. Never taken from the browser body. */
  id: string;
  /** Tenant boundary. Every query is filtered by this value. */
  tenantId: string;
}

export type Visibility = 'private' | 'public';

/** Bytes moving into storage. Independent from processing. */
export type UploadState =
  | 'created'
  | 'authorized'
  | 'uploading'
  | 'uploaded'
  | 'verified'
  | 'aborted'
  | 'expired';

/** Derivative work. A verified upload can still fail processing. */
export type ProcessingState =
  | 'none'
  | 'queued'
  | 'processing'
  | 'ready'
  | 'partially_ready'
  | 'failed'
  | 'retrying'
  | 'deleting'
  | 'deleted'
  | 'quarantined';

export type JobState =
  | 'queued'
  | 'processing'
  | 'retrying'
  | 'succeeded'
  | 'failed'
  | 'dead'
  | 'cancelled'
  /** Durable job-record state for an active worker (1.3.0). Synonym of processing. */
  | 'running'
  /** Reconciliation: missing from BullMQ or timed out (1.3.0). */
  | 'lost';

/** Durable job-record states stored in `filevora_jobs` (1.3.0). */
export type JobRecordState =
  'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'lost';

export type FileOperation =
  | 'upload.create'
  | 'upload.read'
  | 'upload.write'
  | 'upload.complete'
  | 'upload.abort'
  | 'file.read'
  | 'file.list'
  | 'file.delete'
  | 'file.trash'
  | 'file.restore'
  | 'file.purge'
  | 'file.touch'
  | 'file.visibility'
  | 'delivery.sign'
  | 'delivery.revoke'
  | 'process.request'
  | 'file.import'
  | 'job.read'
  | 'job.cancel'
  | 'jobs.read'
  | 'jobs.retry'
  | 'jobs.cancel'
  | 'jobs.retry.bulk'
  | 'files.reprocess'
  | 'events.read'
  | 'webhook.register'
  | 'retention.read'
  | 'retention.run'
  | 'trash.empty'
  | 'usage.read'
  | 'usage.read.owner'
  | 'metadata.export'
  | 'metadata.import'
  | 'dedup.report'
  | 'bulk.trash'
  | 'bulk.restore'
  | 'bulk.purge'
  | 'bulk.tags'
  | 'bulk.attrs'
  | 'bulk.visibility'
  | 'bulk.favorite'
  | 'bulk.libraryHidden'
  | 'bulk.reprocess'
  | 'bulk.read'
  | 'archive.create'
  | 'archive.read'
  | 'archive.cancel'
  | 'folder.create'
  | 'folder.list'
  | 'folder.contents'
  | 'folder.rename'
  | 'folder.move'
  | 'folder.delete'
  | 'folder.trash'
  | 'folder.restore'
  | 'file.move'
  | 'file.rename'
  | 'file.focus';

export interface FileVariant {
  id: string;
  fileId: string;
  name: string;
  recipeId: string;
  recipeVersion: number;
  mimeType: string;
  bytes: number;
  width?: number;
  height?: number;
  durationMs?: number;
  checksum: string;
  status: 'ready' | 'failed';
  createdAt: string;
  /** Crop box on a smart version (`metadata_json.crop`). */
  crop?: SmartCropMetadata;
  /** `metadata_json.cropError.code` when the smart version failed. */
  errorCode?: string;
  /** @experimental HLS package details, only on the `hls` version. */
  hls?: HlsVersionDetails;
}

/**
 * @experimental HLS output (ADR 0030). Package details on the `hls` version.
 * Renditions are ascending by height; `bitrate` is the master playlist
 * BANDWIDTH in bits per second.
 */
export interface HlsVersionDetails {
  packageId: string;
  segmentSeconds: number;
  segmentFormat: 'fmp4' | 'ts';
  /** `none` when the source has no audio stream. */
  audio: 'shared' | 'muxed' | 'none';
  renditions: Array<{
    name: string;
    width: number;
    height: number;
    bitrate: number;
    codecs?: string;
  }>;
}

/**
 * @experimental HLS output (ADR 0030). Result of `files.getHlsUrl`.
 * Private files: `{base}/content/hls/{token}/master.m3u8`, valid until
 * `expiresAt`. Public files: `{base}/public/{fileId}/hls/master.m3u8`,
 * `expiresAt` null.
 */
export interface HlsUrlResult {
  fileId: string;
  url: string;
  expiresAt: string | null;
  packageId: string;
}

/**
 * @experimental HLS output (ADR 0030). Result of `files.getHlsInfo`: package
 * metadata without URLs or storage keys. `bytes` is the whole package.
 */
export interface HlsInfo extends HlsVersionDetails {
  fileId: string;
  bytes: number;
  /** Media segment objects in the package, all renditions together (init segments excluded). */
  segmentCount: number;
  durationMs: number | null;
  createdAt: string;
}

/**
 * @experimental HLS output (ADR 0030). Result of `files.openHlsPrivate` and
 * `files.openHlsPublic`, for a host that serves HLS routes without
 * `filevora/http`: a 302 to a short-lived presigned segment URL (redirect mode),
 * or the bytes with the headers to send (playlists, and segments in proxy mode).
 */
export type HlsDeliveryResult =
  | { kind: 'redirect'; location: string; cacheControl: string }
  | {
      kind: 'body';
      status: 200 | 206;
      body: ReadableStream<Uint8Array> | Uint8Array;
      contentType: string;
      contentLength: number;
      contentRange?: string;
      cacheControl: string;
      acceptRanges?: 'bytes';
    };

export type FileKind =
  'image' | 'video' | 'audio' | 'pdf' | 'tabular' | 'other';

export type FileProcessingStatus =
  'none' | 'queued' | 'processing' | 'completed' | 'failed' | 'partial';

export interface FileVersionInfo {
  /** `_original`, `thumbnail`, `optimized`, `hd`, `page-1`, or `normalized`. */
  version: string;
  status: 'ready' | 'processing' | 'failed' | 'missing';
  mime?: string;
  extension?: string;
  bytes?: number;
  width?: number;
  height?: number;
  durationMs?: number;
  codec?: string;
  container?: string;
  /** Short-lived signed URL when the version is ready. */
  url?: string;
  errorCode?: string;
  /** Crop box on a smart version. Omitted on counterparts and failed rows. */
  crop?: SmartCropMetadata;
  /** @experimental HLS package details on the `hls` version (detailed views). */
  hls?: HlsVersionDetails;
}

/**
 * Agent-facing file payload. Upload, get, and delivery all use this shape.
 * `createdAt` is the time the file row was stored.
 */
export interface FileInfo {
  fileId: string;
  kind?: FileKind;
  processingStatus: FileProcessingStatus;
  versions: Record<string, FileVersionInfo>;
  createdAt?: string;
  updatedAt?: string;
}

/** Why a file entered trash (`user` action or retention policy). */
export type TrashReason = 'user' | 'retention';

export interface FileRecord {
  id: string;
  tenantId: string;
  ownerId: string;
  originalName: string;
  /** Parent folder id. Null is the root (ADR 0042). */
  parentId: string | null;
  /**
   * Public name. Distinct from `originalName`. Existing rows are backfilled
   * with the asset id, not the ingest name.
   */
  displayName: string;
  declaredMime: string;
  detectedMime: string | null;
  bytes: number;
  checksum: string | null;
  visibility: Visibility;
  uploadState: UploadState;
  processingState: ProcessingState;
  preset: string | null;
  /**
   * Manual point from `focus_json` when that source is manual. Otherwise the
   * `crop.focus` of a ready smart version. Omitted when neither exists.
   */
  focus?: {
    x: number;
    y: number;
    source: SmartCropMetadata['focus']['source'];
  };
  metadata: Record<string, string>;
  /** Host attributes. Keys reserved by the SDK (`filevora*`) are omitted. */
  attrs: Record<string, string>;
  tags: Array<{ tag: string; category: string }>;
  libraryHidden: boolean;
  /** Set for text-only assets that have no object bytes. */
  textContent: string | null;
  /** True when the current principal has favorited this file. */
  favorited?: boolean;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  /** ISO timestamp when the file entered trash; null when live. */
  trashedAt?: string | null;
  /** Earliest ISO time automatic purge may permanently delete the file. */
  purgeAfter?: string | null;
  /** Why the file was trashed; null when not in trash. */
  trashReason?: TrashReason | null;
  description?: {
    long: string | null;
    short: string | null;
    status: 'pending' | 'done' | 'failed' | null;
    error: string | null;
    describedAt: string | null;
    model: string | null;
    tags: Array<{ tag: string; category: string }>;
  };
  variants: FileVariant[];
  /** Same file in the shared agent shape. */
  info?: FileInfo;
  /** Set when dedup disclosure allows it (ADR 0039). */
  deduplicated?: boolean;
  dedupOutcome?: DedupOutcome;
  /** Existing file id when `dedupOutcome` is `returned-existing` and readable. */
  duplicateOf?: string;
  /** Low-res preview metadata from shared content (ADR 0041). */
  placeholder?: Placeholder | null;
}

/**
 * Permanent folder delete. Children are reattached to the deleted folder's
 * parent. File rows, bytes, versions, and embeddings stay.
 */
export interface DeleteFolderResult {
  id: string;
  reattachedFiles: number;
  reattachedFolders: number;
}

/** One folder row (ADR 0042). `parentId` null is the root. */
export interface FolderRecord {
  id: string;
  tenantId: string;
  parentId: string | null;
  name: string;
  createdAt: string;
  updatedAt: string;
  trashedAt: string | null;
}

/** One step of a contents breadcrumb, root first. */
export interface FolderPathSegment {
  id: string;
  name: string;
}

/** A ready derived version on a contents file item. The original is omitted. */
export interface FolderContentsVersion {
  name: string;
  mimeType: string;
  bytes: number;
  url: string;
  expiresAt: string;
}

/** A child folder on a contents page. No bytes, versions, or URLs. */
export interface FolderContentsFolderItem {
  kind: 'folder';
  id: string;
  name: string;
  parentId: string | null;
  createdAt: string;
}

/** A child file on a contents page. `name` is `displayName`, not `originalName`. */
export interface FolderContentsFileItem {
  kind: 'file';
  id: string;
  name: string;
  bytes: number;
  contentType: string;
  createdAt: string;
  lastAccessedAt: string | null;
  description: string | null;
  versions: FolderContentsVersion[];
}

export type FolderContentsItem =
  FolderContentsFolderItem | FolderContentsFileItem;

/**
 * One page of `GET /folders/contents`. `path` is empty at the root.
 * `parentId` is null at the root.
 */
export interface FolderContents {
  parentId: string | null;
  path: FolderPathSegment[];
  items: FolderContentsItem[];
  page: number;
  limit: number;
  total: number;
}

export interface UploadPartRecord {
  partNumber: number;
  etag: string;
  bytes: number;
  checksum: string | null;
  completedAt: string;
}

export type UploadTransport = 'chunked-http' | 's3-multipart';

export interface Upload {
  id: string;
  fileId: string;
  tenantId: string;
  ownerId: string;
  status: UploadState;
  transport: UploadTransport;
  partSize: number;
  declaredBytes: number;
  partCount: number;
  expiresAt: string;
  receivedParts: UploadPartRecord[];
  /** Present for S3. Not a permanent credential. */
  storageUploadId?: string;
  /** Set when instant dedup skips byte upload (ADR 0039). */
  deduplicated?: true;
  file?: FileRecord;
}

export function isDeduplicatedCreateUpload(
  upload: Upload,
): upload is Upload & { deduplicated: true; file: FileRecord } {
  return upload.deduplicated === true && upload.file !== undefined;
}

export interface SignedPart {
  partNumber: number;
  method: 'PUT';
  uploadUrl: string;
  headers: Record<string, string>;
}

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

export type DedupMode = 'store' | 'share' | 'return-existing';
export type DedupOutcome = 'shared' | 'returned-existing' | 'stored';

export interface UploadPolicy {
  /** Server-side owner. Ignored when it disagrees with the authenticated principal. */
  ownerId?: string;
  maxFileBytes?: number;
  allowedMimeTypes?: string[];
  /**
   * Plan preset for this request. When set, it replaces the preset in the body.
   * A host uses this so a client cannot ask for a preset the plan does not allow.
   */
  preset?: string;
  /**
   * When true, this request asks for a description even if the body says false.
   * When false, this request does not ask for one. Omit it to keep the body and
   * `FILEVORA_DESCRIBE_FILES`.
   */
  describe?: boolean;
  /** Forces dedup behavior for this upload. `off` means store. */
  dedup?: 'off' | DedupMode;
  /** Rejects the resolved dedup mode when listed. */
  dedupForbid?: Array<'store' | 'share' | 'return-existing'>;
  /**
   * Per-tenant storage quota in bytes (originals + pending).
   * `null` = unlimited for this tenant; `undefined` = fall back to
   * `defaults.tenantQuotaBytes` / `FILEVORA_TENANT_QUOTA_BYTES`.
   */
  tenantQuotaBytes?: number | null;
  /**
   * Optional per-owner cap inside the tenant, enforced in addition to the
   * tenant quota. `null` = unlimited for that owner; `undefined` = no owner cap.
   */
  ownerQuotaBytes?: number | null;
  /**
   * Per-request trash switch. Absent uses `FILEVORA_TRASH_ENABLED`.
   * `true` makes `DELETE` soft-trash. `false` makes `DELETE` permanent and
   * refuses explicit trash, restore, and empty-trash for this request.
   */
  trashEnabled?: boolean;
  /**
   * Per-request user-trash window in days. Absent uses
   * `FILEVORA_TRASH_RETENTION_DAYS`. An integer from 1 to 3650.
   */
  trashRetentionDays?: number;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/**
 * Input for semantic search (`POST /files/semantic-search`, `files.semanticSearch`).
 *
 * @experimental Shipped and tested, but excluded from the 1.0 semver stability promise.
 */
export interface SemanticSearchFilesInput {
  /** Natural-language prompt in any language, 1 to 2000 characters after trimming. */
  query: string;
  type?:
    | 'image'
    | 'video'
    | 'document'
    | 'audio'
    | Array<'image' | 'video' | 'document' | 'audio'>;
  createdFrom?: string;
  createdTo?: string;
  updatedFrom?: string;
  updatedTo?: string;
  visibility?: Visibility;
  /** Exact MIME type, or a prefix ending in `/`. */
  mime?: string;
  filename?: string;
  tags?: string | string[];
  tagsAll?: string | string[];
  tagCategory?: string;
  sizeMin?: number;
  sizeMax?: number;
  widthMin?: number;
  heightMin?: number;
  durationMin?: number;
  durationMax?: number;
  /** Processing state, for example `ready`. */
  status?: string;
  preset?: string;
  /** Minimum cosine similarity from 0 to 1 (maximum distance is `1 - minScore`). */
  minScore?: number;
  /** Hard cap on results across all pages, 1 to 1000. */
  maxResults?: number;
  /** Page size, 1 to 100. */
  limit?: number;
  /** `nextCursor` from the previous page of the same search. */
  cursor?: string;
}

/**
 * Single semantic search match with cosine similarity score.
 *
 * @experimental Shipped and tested, but excluded from the 1.0 semver stability promise.
 */
export interface SemanticSearchFileHit {
  /** Cosine similarity rounded to 6 decimals. */
  score: number;
  file: FileRecord;
}

/**
 * Paginated response from semantic search (`POST /files/semantic-search`, `files.semanticSearch`).
 *
 * @experimental Shipped and tested, but excluded from the 1.0 semver stability promise.
 */
export interface SemanticSearchFilesPage {
  items: SemanticSearchFileHit[];
  nextCursor: string | null;
  meta: {
    model: string;
    dimensions: number;
    minScore: number;
    maxResults: number;
    /** Embedded assets that passed the filters and were scored. */
    candidatesScored: number;
    /** True when maxResults ended the results while more matches existed. */
    capped: boolean;
  };
}

export type InactivityEvidence =
  'application-touch' | 'url-issued' | 'proxy-access';

/** List filter for trashed rows (`exclude` is the default when omitted). */
export type TrashedListFilter = 'exclude' | 'include' | 'only';

/**
 * Result of permanent `files.delete` / `files.purge`.
 * Fields are omitted when the file did not reference shared content.
 */
export interface PurgeFileResult {
  /**
   * Physical bytes removed. Shared content bytes count only when this call
   * released the last reference. Exclusive copies still count.
   */
  bytesFreed?: number;
  /**
   * True when shared content bytes remain because another file still
   * references them. Other file ids are not included.
   */
  contentStillReferenced?: boolean;
}

/** Options for `files.delete` when trash is enabled. */
export interface DeleteFileOptions {
  /** Bypass trash and permanently purge. */
  permanent?: boolean;
}

/** Options for `files.get` / `files.getMany` trash visibility. */
export interface GetFileOptions {
  /** Return a trashed file instead of `FILE_NOT_FOUND`. */
  includeTrashed?: boolean;
}

/** Options for emptying the tenant trash. */
export interface EmptyTrashOptions {
  /** Limit purge to one owner's trashed files. */
  ownerId?: string;
  /** Count eligible files without deleting. */
  dryRun?: boolean;
}

/** Per-id outcome for `trashMany` / `restoreMany`. */
export interface BatchFileOpResult {
  fileId: string;
  ok: boolean;
  errorCode?: string;
}

/** Bulk API operation (1.8.0). Maps to per-item service methods in ADR 0040. */
export type BulkOperation =
  | 'trash'
  | 'restore'
  | 'purge'
  | 'tags'
  | 'attrs'
  | 'visibility'
  | 'favorite'
  | 'libraryHidden'
  | 'reprocess';

/** Execution mode for `files.bulk` (1.8.0). */
export type BulkExecutionMode = 'auto' | 'sync' | 'async';

/** Durable bulk run state stored in `filevora_bulk_runs` (1.8.0). */
export type BulkRunState =
  'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';

/**
 * List-query filter for bulk/archive selection. Structurally the same as
 * `ListQueryInput` from `filevora/server` / GET /files query parameters.
 */
export interface BulkListFilter {
  limit?: number;
  cursor?: string;
  kind?: string;
  type?: string | string[];
  types?: string | string[];
  createdFrom?: string;
  createdTo?: string;
  createdAfter?: string;
  updatedFrom?: string;
  updatedTo?: string;
  tag?: string | string[];
  tags?: string | string[];
  tagsAll?: string | string[];
  tagCategory?: string;
  q?: string;
  mime?: string;
  filename?: string;
  sizeMin?: number;
  sizeMax?: number;
  durationMin?: number;
  durationMax?: number;
  widthMin?: number;
  heightMin?: number;
  status?: string;
  processingStatus?: string;
  descriptionStatus?: string;
  visibility?: string;
  preset?: string;
  hasDescription?: boolean;
  favorited?: boolean;
  includeHidden?: boolean;
  trashed?: TrashedListFilter | string;
  checksum?: string;
  sort?: string;
  order?: string;
}

/** Input for `files.bulk` (1.8.0). */
export interface BulkInput {
  operation: BulkOperation;
  mode?: BulkExecutionMode;
  fileIds?: string[];
  filter?: BulkListFilter;
  /** Required for filter selections unless `allowAll: true`. */
  expectedCount?: number;
  allowAll?: boolean;
  /** Opt-in DB-only atomic apply (tags, attrs, favorite, libraryHidden). */
  atomic?: boolean;
  idempotencyKey?: string;
  /** Purge requires `confirm: 'permanently-delete'`. */
  confirm?: string;
  params?: Record<string, unknown>;
}

/** Per-file outcome for bulk APIs (1.8.0). */
export interface BulkItemResult {
  fileId: string;
  ok: boolean;
  changed?: boolean;
  errorCode?: string;
}

/** Completed sync bulk or final async report summary (1.8.0). */
export interface BulkResult {
  bulkId: string;
  operation: BulkOperation;
  mode: 'sync' | 'async';
  state: BulkRunState;
  total: number;
  succeeded: number;
  failed: number;
  skipped: number;
  items: BulkItemResult[];
  startedAt: string;
  finishedAt?: string;
}

/** Reference returned when bulk work continues asynchronously (1.8.0). */
export interface BulkJobRef {
  bulkId: string;
  jobId: string;
}

/** Resolved row in a ZIP archive (1.8.0). */
export interface ArchiveItem {
  fileId: string;
  version: string;
  storageKey: string;
  bytes: number;
  entryName: string;
}

/** File excluded from an archive at mint or stream time (1.8.0). */
export interface ArchiveSkipped {
  fileId: string;
  reason: string;
  errorCode?: string;
}

/** Archive delivery mode (1.8.0). */
export type ArchiveMode = 'stream' | 'prepared';

/** Archive row status (1.8.0). */
export type ArchiveStatus =
  'active' | 'preparing' | 'ready' | 'failed' | 'cancelled' | 'expired';

/** Short-lived signed archive URL from `files.createArchive` (1.8.0). */
export interface ArchiveGrant {
  archiveId: string;
  url: string;
  expiresAt: string;
  filename: string;
  fileCount: number;
  totalBytes: number;
  skipped: ArchiveSkipped[];
  mode: ArchiveMode;
}

/** Per-file or per-kind version selector for archives (1.8.0). */
export type ArchiveVersionInput =
  string | Partial<Record<FileKind | 'default', string>>;

/** Input for `files.createArchive` (1.8.0). */
export interface ArchiveCreateInput {
  fileIds?: string[];
  filter?: BulkListFilter;
  expectedCount?: number;
  allowAll?: boolean;
  version?: ArchiveVersionInput;
  strictVersion?: boolean;
  naming?: 'original' | 'id';
  folders?: 'none' | 'kind' | 'date';
  includeManifest?: boolean;
  filename?: string;
  mode?: ArchiveMode;
  expiresInSeconds?: number;
}

/** Archive row summary from `files.getArchive` (1.8.0). */
export interface ArchiveStatusReport {
  archiveId: string;
  status: ArchiveStatus;
  mode: ArchiveMode;
  filename: string;
  fileCount: number;
  totalBytes: number;
  skipped: ArchiveSkipped[];
  expiresAt: string;
  createdAt: string;
  /** Presigned GET for `prepared` archives when status is `ready`. */
  url?: string;
}

/**
 * Optional batch authorization for bulk/archive (1.8.0). Wired on HTTP handler
 * options in a later step; declared here for SDK types.
 */
export type AuthorizeMany = (input: {
  principal: Principal;
  operation: FileOperation;
  files: FileRecord[];
  request?: Request;
}) => Promise<Record<string, boolean>>;

/** Report from `files.emptyTrash`. */
export interface EmptyTrashReport {
  dryRun: boolean;
  filesPurged: number;
  bytesPurged: number;
  items: Array<{
    fileId: string;
    bytes: number;
  }>;
}

/** Report from `files.purgeExpiredTrash` / `filevora trash purge-expired`. */
export interface PurgeExpiredTrashReport {
  dryRun: boolean;
  filesPurged: number;
  bytesPurged: number;
  items: Array<{
    fileId: string;
    bytes: number;
  }>;
}

/** Per-tenant trash counts from `files.trashStats` / `filevora trash stats`. */
export interface TrashStatsReport {
  tenants: Array<{
    tenantId: string;
    files: number;
    bytes: number;
    expiredFiles: number;
    expiredBytes: number;
  }>;
  totalFiles: number;
  totalBytes: number;
}

/** Options for `files.duplicateReport` / `GET /files/duplicates`. */
export interface DuplicateReportOptions {
  ownerId?: string;
  limit?: number;
  cursor?: string;
}

/** One duplicate group in a tenant duplicate report. */
export interface DuplicateReportGroup {
  checksum: string;
  bytes: number;
  detectedMime: string;
  fileCount: number;
  logicalBytes: number;
  savedBytes: number;
  /** Live file ids in this group that the caller may read. */
  fileIds: string[];
}

/** Options for `files.getUsage` / `GET /usage`. */
export interface GetUsageOptions {
  /** Narrow aggregates to one owner inside the tenant. */
  ownerId?: string;
  /** Bypass the Redis usage cache and recompute from the database. */
  fresh?: boolean;
}

/** One type bucket in a usage report (`byType`). */
export interface UsageTypeBucket {
  files: number;
  bytes: number;
}

/** Quota (or owner-quota) block inside `UsageReport`. */
export interface UsageQuotaBlock {
  /** `null` when unlimited. */
  limitBytes: number | null;
  usedBytes: number;
  /** `null` when unlimited; never negative. */
  remainingBytes: number | null;
  /** `null` when unlimited; clamped to at most 1. */
  usedRatio: number | null;
  /** Quota counts originals + pending uploads (Option A). */
  counts: 'originals';
  source: 'policy' | 'config' | 'none';
}

/** Type breakdown aligned with list `type` filters. */
export interface UsageByType {
  image: UsageTypeBucket;
  video: UsageTypeBucket;
  audio: UsageTypeBucket;
  document: UsageTypeBucket;
  text: UsageTypeBucket;
  /** Present only when some verified live files match none of the list types. */
  other?: UsageTypeBucket;
}

/**
 * Tenant (or owner) storage usage. `schemaVersion` is 1 for this shape.
 * See [ADR 0034](../../../adr/0034-tenant-usage-and-quotas.md).
 */
export interface UsageReport {
  schemaVersion: 1;
  tenantId: string;
  ownerId: string | null;
  generatedAt: string;
  cached: boolean;
  /**
   * Tenant plan limit vs counted bytes (originals + pending).
   * With `ownerId`, `usedBytes` is that owner's contribution toward the tenant limit.
   */
  quota: UsageQuotaBlock;
  /** Owner quota block when `ownerId` is set and an owner limit applies; else `null`. */
  owner: UsageQuotaBlock | null;
  /**
   * Non-tombstone file rows (live + trash + pending). Not the sum of `byType`.
   */
  files: { count: number };
  byType: UsageByType;
  storage: {
    originalBytes: number;
    /** Distinct content bytes plus originals without `content_id` (no double-count). */
    physicalOriginalBytes: number;
    /** `originalBytes` minus `physicalOriginalBytes`, floored at 0. */
    dedupSavedBytes: number;
    versionBytes: number;
    pendingBytes: number;
    totalBytes: number;
  };
  trash: { files: number; bytes: number };
}

export interface RetentionReport {
  dryRun: boolean;
  filesEligible: number;
  bytesEligible: number;
  filesDeleted: number;
  /** Files permanently removed because trash purge_after elapsed. */
  trashPurged: number;
  /** Live files moved into trash (retention grace > 0). */
  filesTrashed: number;
  /**
   * Stale HLS packages removed by the package sweep (0 in a dry run).
   * @experimental HLS output.
   */
  hlsPackagesDeleted?: number;
  items: Array<{
    fileId: string;
    bytes: number;
    reason: string;
  }>;
}

export interface NormalizeColumn {
  type: 'string' | 'number' | 'boolean' | 'email' | 'date';
  required?: boolean;
}

export interface NormalizeRequest {
  kind: 'tabular';
  output?: 'json' | 'jsonl' | 'csv';
  schema?: {
    columns: Record<string, NormalizeColumn>;
  };
  invalidRows?: 'collect' | 'fail';
  sheet?: string;
  locale?: string;
}

export interface RowError {
  row: number;
  column: string;
  code: string;
  valuePreview: string;
}

export interface NormalizeResult {
  fileId: string;
  schemaVersion: number;
  output: { format: string; variantId: string };
  rowsRead: number;
  rowsAccepted: number;
  rowsRejected: number;
  errors: RowError[];
}

export type TransformRecipe =
  | {
      id: string;
      kind: 'image.resize';
      width: number;
      format?: 'webp' | 'jpeg' | 'png' | 'avif';
      quality?: number;
    }
  | {
      id: string;
      kind: 'video.thumbnail';
      atSeconds?: number;
      width: number;
      format?: 'webp' | 'png';
    }
  | {
      id: string;
      kind: 'video.transcode';
      source?: string;
      codec?: 'h264';
      maxHeight?: number;
      width?: number;
      container?: 'mp4';
    }
  | {
      id: string;
      kind: 'video.trim';
      startSeconds: number;
      endSeconds: number;
    }
  | {
      id: string;
      kind: 'video.crop';
      width: number;
      height: number;
      x: number;
      y: number;
    }
  | {
      id: string;
      kind: 'audio.transcode';
      codec?: 'aac' | 'mp3' | 'opus';
      normalize?: boolean;
    }
  | {
      id: string;
      kind: 'audio.trim';
      startSeconds: number;
      endSeconds: number;
    }
  | {
      id: string;
      kind: 'pdf.extract';
    }
  | {
      id: string;
      kind: 'tabular.normalize';
      request: NormalizeRequest;
    };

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
