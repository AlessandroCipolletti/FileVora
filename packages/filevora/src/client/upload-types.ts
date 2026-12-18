import type { DedupMode } from '../types/index.js';
import type { ResumeStore } from './resume-store.js';

type HeaderSource = Headers | Record<string, string> | Array<[string, string]>;

export interface UploadProgress {
  bytesUploaded: number;
  totalBytes: number;
  percentage: number;
}

export type UploadState =
  'queued' | 'uploading' | 'paused' | 'completed' | 'cancelled' | 'failed';

export interface UploadClientOptions {
  /** Base URL of `createFilesHandler`, for example `/api/files` or `https://app.example/api/files`. */
  endpoint: string;
  fetch?: typeof fetch;
  headers?: HeaderSource | (() => HeaderSource | Promise<HeaderSource>);
  partConcurrency?: number;
  fileConcurrency?: number;
  retry?: { maxAttempts?: number; baseDelayMs?: number };
  resumeStore?: ResumeStore;
  progress?: { channel?: 'sse' | 'poll'; pollMs?: number };
  /** When true, hash each file before `createUpload` (main-thread CPU on large files). */
  computeChecksum?: boolean;
}

/** Query for `GET /files`. Arrays are repeated parameters. `document` means PDF, text, CSV, and Office files. */
export interface ListFilesQuery {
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
  /** Trash visibility: default `exclude`. Use `only` for the Deleted view. */
  trashed?: 'exclude' | 'include' | 'only';
  sort?: 'created' | 'updated' | 'size' | 'filename' | 'trashedAt';
  order?: 'asc' | 'desc';
  /** `root` or a folder id. Omitted does not filter by folder. */
  parent?: string;
}

/** Query for `GET /folders`. `parent` is `root` or a folder id. */
export interface ListFoldersQuery {
  parent: string;
  limit?: number;
  cursor?: string;
  trashed?: 'exclude' | 'include' | 'only';
}

/** Query for `GET /folders/contents`. Omitting `parent` lists the root. */
export interface ListFolderContentsQuery {
  parent?: string;
  page?: number;
  limit?: number;
}

export interface UploadOptions {
  preset?: string;
  metadata?: Record<string, string>;
  resume?: {
    enabled?: boolean;
    strategy?: 'indexeddb' | 'memory';
    persistBlob?: 'never' | 'auto' | 'always';
    maxPersistedBytes?: number;
  };
  checksum?: string;
  onDuplicate?: DedupMode;
  describe?: boolean;
  webhook?: { url: string; secret?: string };
  signal?: AbortSignal;
  onProgress?: (progress: UploadProgress) => void;
}

export interface HistoryVariant {
  name: string;
  url: string;
  mimeType: string;
}

export interface UploadHistoryItem {
  localId: string;
  filename: string;
  status: UploadState;
  bytesUploaded: number;
  totalBytes: number;
  percentage: number;
  fileId?: string;
  originalUrl?: string;
  variants?: HistoryVariant[];
}

export interface UploadHistory {
  inFlight: UploadHistoryItem[];
  sinceLoad: UploadHistoryItem[];
  completed: UploadHistoryItem[];
}

export interface UploadTask {
  readonly state: UploadState;
  on(event: 'progress', listener: (progress: UploadProgress) => void): void;
  on(event: 'state', listener: (state: UploadState) => void): void;
  pause(): void;
  resume(): void;
  cancel(): Promise<void>;
  /** Resolves when the upload is verified. Processing may still be pending. */
  complete(): Promise<UploadedFile>;
}

export interface UploadedFile {
  id: string;
  checksum: string | null;
  bytes: number;
  uploadState: string;
  processingState: string;
  originalName: string;
  detectedMime: string | null;
}
