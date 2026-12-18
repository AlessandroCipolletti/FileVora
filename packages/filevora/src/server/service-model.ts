import type { DedupMode, FileRecord, Visibility } from '../types/index.js';
import type { FileTransformInput } from '../transform/schema.js';
import type { WebhookRequest } from '../webhooks/target.js';

/** Body of `transform`. Validated at runtime with the same rules as `POST /files/:fileId/transform`. */
export interface TransformRequest {
  preset?: string;
  replace?: boolean;
  operations?: FileTransformInput['operations'];
  webhook?: WebhookRequest;
}

export interface TransformLaunch {
  launched: true;
  jobId: string;
  fileId: string;
  sourceFileId: string;
  replace: boolean;
}

export interface DirectUploadGrant {
  mode: 'single' | 'multipart';
  uploadId: string;
  fileId: string;
  key: string;
  expiresAt: string;
  url?: string;
  headers?: Record<string, string>;
  multipartUploadId?: string;
  partSize?: number;
  parts?: Array<{ partNumber: number; url: string; expiresAt: string }>;
}

/** Bytes of one delivered version. `body` is a stream, or a `Uint8Array` for a range read. */
export interface OpenedContent {
  record: FileRecord;
  body: Uint8Array | ReadableStream<Uint8Array>;
  start: number;
  end: number;
  total: number;
  contentType: string;
  fileName: string;
  /** `attachment` forces a download. `inline` is for proxy playback. */
  disposition?: 'inline' | 'attachment';
}

export interface WatchProgressOptions {
  /** Prefix for version URLs on the terminal event, for example `https://app.test/api/files`. */
  baseUrl?: string;
  /** Delay between snapshots. Default 100. */
  intervalMs?: number;
  /**
   * How long to wait for a requested description after processing is terminal, in
   * milliseconds. Default 600000. The stream then closes with the last snapshot sent.
   */
  descriptionTimeoutMs?: number;
  signal?: AbortSignal;
}

export const DESCRIPTION_STREAM_TIMEOUT_MS = 600_000;

export const SUMMARY_BATCH_CAP = 20;

export const NO_HLS = 'No HLS version. Process the file with preset video-hls.';

export interface CreateUploadInput {
  filename: string;
  mimeType: string;
  bytes: number;
  checksum?: string;
  idempotencyKey?: string;
  metadata?: Record<string, string>;
  preset?: string;
  visibility?: Visibility;
  webhook?: WebhookRequest;
  describe?: boolean;
  onDuplicate?: DedupMode;
  /** Folder to place the file in. Omitted or null is the root. */
  parentId?: string | null;
}

export interface FileRow {
  id: string;
  tenant_id: string;
  owner_id: string;
  original_name: string;
  declared_mime: string;
  detected_mime: string | null;
  bytes: number;
  checksum: string | null;
  original_object_key: string | null;
  visibility: string;
  upload_state: string;
  processing_state: string;
  preset: string | null;
  metadata_json: string;
  pinned: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  trashed_at?: string | null;
  purge_after?: string | null;
  trash_reason?: string | null;
  trashed_by?: string | null;
  url_salt?: string | null;
  description_long?: string | null;
  description_short?: string | null;
  description_status?: string | null;
  description_error?: string | null;
  described_at?: string | null;
  description_model?: string | null;
  describe_requested?: number | null;
  library_hidden?: number | null;
  text_content?: string | null;
  content_id?: string | null;
  parent_id?: string | null;
  display_name?: string | null;
  focus_json?: string | null;
}

export interface SessionRow {
  id: string;
  file_id: string;
  tenant_id: string;
  owner_id: string;
  status: string;
  transport: string;
  part_size: number;
  declared_bytes: number;
  part_count: number;
  expires_at: string;
  idempotency_key: string | null;
  declared_mime: string;
  filename: string;
  preset: string | null;
  metadata_json: string;
  checksum: string | null;
  created_at: string;
  storage_upload_id?: string | null;
  object_key?: string | null;
}

export interface PartRow {
  upload_session_id: string;
  part_number: number;
  etag: string;
  checksum: string | null;
  bytes: number;
  object_key: string;
  completed_at: string;
}

export type EventListFilter = {
  after?: string;
  types?: string[];
  fileId?: string;
  limit?: number;
  waitMs?: number;
  /** Aborts a pending long poll (SSE disconnect, watchEvents stop). */
  signal?: AbortSignal;
};

export type UploadMetricMode = 'chunked' | 'direct' | 'url' | 'text';

/** `filevora.upload.mode` of a quota rejection (`transform` = derived files). */
export type QuotaMetricMode = UploadMetricMode | 'transform';

/**
 * What an upload completion learned before it finished or failed, for the
 * upload metrics. Unset `mode` (the session was not found) records nothing;
 * `skip` marks an idempotent re-complete of a verified session.
 */
export interface UploadProbe {
  mode?: UploadMetricMode;
  /** Epoch ms the upload started (session `created_at`, download start, call start). */
  startedAt?: number;
  skip?: boolean;
}
