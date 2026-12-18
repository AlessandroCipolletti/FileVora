import type {
  DedupMode,
  FileRecord,
  UploadState,
  Visibility,
} from './files.js';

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
