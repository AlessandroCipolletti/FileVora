import type {
  Principal,
  FileOperation,
  FileKind,
  FileRecord,
} from './files.js';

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
