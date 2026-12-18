import type { Placeholder } from '../placeholders/types.js';
import type { SmartCropMetadata } from '../smart-crop/types.js';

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

export type DedupMode = 'store' | 'share' | 'return-existing';
export type DedupOutcome = 'shared' | 'returned-existing' | 'stored';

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
