import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { ResolvedConfig } from '../config/load.js';
import { enqueueAssetDescription } from '../descriptions/queue.js';
import {
  cursorValue,
  encodeListCursor,
  encodeParentListCursor,
  parseListQuery,
  storedListSql,
  type ListQueryInput,
} from './list-query.js';
import {
  LIVE_FILE_PREDICATE,
  NOT_TOMBSTONE_PREDICATE,
  TRASHED_FILE_PREDICATE,
} from './live-file.js';
import {
  assertExplicitTrashAllowed,
  assertTrashRetentionDays,
  trashEnabledFor,
  trashRetentionDaysFor,
} from './trash-policy.js';
import {
  assertQuotaLimits,
  quotaJobFields,
  quotaRejectionSource,
  resolveQuota,
  type ResolvedQuota,
} from './quota.js';
import { describeIntent } from '../descriptions/policy.js';
import { DESCRIPTION_KEY_MESSAGE } from '../descriptions/messages.js';
import {
  decodeSearchCursor,
  encodeSearchCursor,
  microsToScore,
  CURSOR_MISMATCH_MESSAGE,
} from '../search/cursor.js';
import { embedConfigFrom, embedText, toFloat32 } from '../search/embed.js';
import { fingerprintFor, parseSearchInput } from '../search/query.js';
import { QueryVectorCache } from '../search/query-cache.js';
import { rankEmbeddings } from '../search/rank.js';
import { fail, isFileSdkError } from '../errors/error.js';
import {
  addSeconds,
  assetObjectKey,
  createId,
  extensionForMime,
  nowIso,
  sha256,
} from '../ids.js';
import { openBackend } from '../metadata/backend.js';
import type { Sql } from '../metadata/sqlite.js';
import {
  metadataObject,
  mimeAllowed,
  publicAttrs,
  sanitizeFilename,
  sniffMime,
} from '../mime.js';
import {
  deliveryCacheKey,
  invalidateDeliveryCache,
  readDeliveryCache,
  writeDeliveryCache,
} from '../security/delivery-cache.js';
import {
  invalidateUsageCache,
  readUsageCache,
  usageCacheKey,
  writeUsageCache,
} from '../security/usage-cache.js';
import { computeUsageReport, listUsageTenantIds } from './usage.js';
import { assertRecipe, type MediaTransform } from '../processors/ffmpeg.js';
import {
  normalizeCsv,
  normalizeXlsx,
  readPdf,
} from '../processors/normalize.js';
import { renderPdfFirstPage } from '../processors/pdf-preview.js';
import { stripImageMetadata } from '../safety/exif.js';
import {
  resolveSnapshotPlaceholder,
  tryInlineImagePlaceholder,
} from '../placeholders/step.js';
import {
  applyPlaceholdersToRecords,
  loadPlaceholdersByContentIds,
  toRecord,
} from '../placeholders/store.js';
import type { Placeholder } from '../placeholders/types.js';
import type { ProgressEvent } from '../progress/event.js';
import { streamsDetailedProgress } from '../progress/estimate.js';
import {
  closeProcessingQueue,
  enqueueProcessingJob,
  processingJobLive,
  queueScope,
  readProcessingJob,
  readProcessingProgress,
  recordProcessingProgress,
  recordProgressPlaceholder,
  removeProcessingJob,
  stopRunner,
} from '../queue/processing-queue.js';
import { readJobTraceLink } from '../queue/telemetry-links.js';
import { assertTransformFits } from '../transform/schema.js';
import { readHlsMetadata } from '../hls/metadata.js';
import {
  assetStarSelect,
  hasFocusJsonColumn,
  markFocusJsonColumn,
} from '../metadata/focus-column.js';
import {
  markVersionMetadataColumn,
  versionMetadataSelect,
} from '../metadata/version-columns.js';
import {
  readManualFocus,
  readVersionCrop,
  readVersionCropErrorCode,
} from '../smart-crop/metadata.js';
import {
  assertHlsSubPath,
  isPlaylist,
  loadHlsTarget,
  openHlsObject,
  type HlsTarget,
} from '../hls/delivery.js';
import { HLS_MIME } from '../hls/keys.js';
import {
  findHlsOnlyPreset,
  HLS_JOB_TYPE,
  hlsJobOptions,
  hlsJobPayload,
  hlsPresetOptions,
  lastTransformHlsOptions,
  stateAfterHlsStop,
} from '../hls/job.js';
import { hlsMasterUrl, verifyHlsToken } from '../security/hls-token.js';
import { measureOriginal } from '../transform/apply.js';
import {
  assertKnownPreset,
  expandTransform,
  HLS_TRANSFORM_PRESET,
  presetQueueAction,
} from '../presets/expand.js';
import { downloadRemote } from '../remote/download.js';
import { assertDetectedSize } from '../safety/limits.js';
import { checkRemoteUrl } from '../remote/policy.js';
import { runCleanup } from '../retention/cleanup.js';
import {
  WEBHOOK_EVENT_NAMES,
  type WebhookEventName,
} from '../webhooks/deliver.js';
import { type WebhookBodyExtras } from '../webhooks/payload.js';
import {
  publishCommittedWake,
  recordSystemEventRow,
  type RecordedEvent,
} from '../webhooks/notify.js';
import {
  assertWebhookUrl,
  webhookFields,
  type WebhookRequest,
} from '../webhooks/target.js';
import {
  plainDeliveryPath,
  safeDownloadName,
  signDeliveryToken,
  verifyDeliveryToken,
  versionTokenName,
} from '../security/delivery.js';
import { deleteKeys } from '../storage/batch-delete.js';
import {
  contentOwnsKey,
  deleteExclusiveFileObjects,
  detachContent,
  finalizeContentRelease,
  putReplacingSharedKey,
} from './content-ref.js';
import {
  applyDedupAfterVerify,
  applyDisclosure,
  applyInstantDedupOnCreate,
  canReadFile,
  type DedupApplyResult,
  willSkipQuotaForReturnExistingDedup,
} from './dedup.js';
import {
  filterReadableFileIds,
  findLiveDuplicateRows,
  listGroupFileRows,
  parseDuplicateReportQuery,
  queryDuplicateGroups,
} from './dedup-find.js';
import type { RequestContext } from './request-context.js';
import {
  listFolderContents as listFolderContentsOp,
  type ListFolderContentsInput,
} from './folder-contents.js';
import {
  assertFileDisplayName,
  displayNameForInsert,
  storedDisplayName,
} from './folder-name.js';
import {
  createFolder as createFolderOp,
  deleteFolder as deleteFolderOp,
  listFolders as listFoldersOp,
  moveFolder as moveFolderOp,
  renameFolder as renameFolderOp,
  requireFolderInTenant,
  resolveFileParent,
  restoreFolder as restoreFolderOp,
  trashFolder as trashFolderOp,
  type ListFoldersInput,
} from './folders.js';
import { concatStored, readAll } from '../storage/stage.js';
import {
  assertBulkAtomicAllowed,
  assertPurgeConfirm,
  BULK_SYNC_TIME_BUDGET_MS,
  BulkSyncDeadlineError,
  parseBulkParams,
  runBulkSync,
  selectionMeta,
} from '../bulk/engine.js';
import {
  assertBulkRequestAuthorized,
  deniedBulkItems,
} from '../bulk/authorize.js';
import { resolveBulkSelection } from '../bulk/selection.js';
import { BULK_JOB_TYPE, newBulkJobId } from '../bulk/async.js';
import {
  BULK_BODY_HASH_KEY,
  bulkRequestBodyHash,
  readBulkBodyHash,
} from '../bulk/idempotency.js';
import {
  bulkRunStateFromResult,
  findBulkRunByIdempotencyKey,
  getBulkRunRow,
  insertBulkRun,
  linkBulkRunJob,
  updateBulkRunReport,
} from '../bulk/store.js';
import {
  bulkAuditDetails,
  bulkLifecycleSummary,
  emitBulkCompleted,
  emitBulkStarted,
} from '../bulk/events.js';
import {
  recordArchiveStreamMetrics,
  recordBulkRunMetrics,
} from '../telemetry/bulk-archive.js';
import { ARCHIVE_JOB_TYPE } from '../archive/async.js';
import { cleanupExpiredArchives } from '../archive/cleanup.js';
import { mintArchiveGrant } from '../archive/mint.js';
import { signPreparedArchiveDownload } from '../archive/prepared-url.js';
import { preparedArchiveObjectKey } from '../archive/prepare-key.js';
import {
  openArchiveZipStream,
  type OpenedArchiveStream,
} from '../archive/stream.js';
import {
  createMemoryArchiveStreamLimiter,
  createRedisArchiveStreamLimiter,
  type ArchiveStreamLimiter,
} from '../archive/stream-limit.js';
import { assertArchiveOperationAuthorized } from '../archive/authorize.js';
import {
  getArchiveRow,
  parseArchiveItems,
  parseArchiveSkipped,
  updateArchiveRow,
} from '../archive/store.js';
import type {
  BatchFileOpResult,
  ArchiveCreateInput,
  ArchiveGrant,
  ArchiveStatusReport,
  BulkInput,
  BulkJobRef,
  BulkResult,
  DeleteFileOptions,
  DeleteFolderResult,
  FileOperation,
  DeliveryResult,
  DuplicateReportGroup,
  DuplicateReportOptions,
  EmptyTrashOptions,
  EmptyTrashReport,
  FileRecord,
  FileVariant,
  FolderContents,
  FolderRecord,
  GetFileOptions,
  GetUsageOptions,
  HlsDeliveryResult,
  HlsInfo,
  HlsUrlResult,
  Page,
  Principal,
  PurgeExpiredTrashReport,
  PurgeFileResult,
  SemanticSearchFilesInput,
  SemanticSearchFilesPage,
  ProcessingJob,
  StorageDriver,
  TrashReason,
  TrashStatsReport,
  UploadPartRecord,
  Upload,
  UsageReport,
  Visibility,
  DedupMode,
} from '../types/index.js';
import type { FileTransformInput } from '../transform/schema.js';
import type { DoctorReport } from '../diagnostics/doctor.js';
import {
  combinedHlsPresetNames,
  findPreset,
  isHlsOnlyPreset,
  listPresets,
  publishesHls,
  type PresetSummary,
} from '../presets/catalog.js';
import { descriptionProgress } from '../progress/description.js';
import {
  ensureEmbeddedWorker,
  filesOptionsFromResolved,
} from '../worker/supervisor.js';
import { toAssetInfo } from './asset-info.js';
import { fileKindOf, hostnameOnly } from '../telemetry/attributes.js';
import {
  metricErrorCode,
  NOOP_SPAN,
  telemetryFor,
  type AttrInput,
  type Telemetry,
  type TelemetrySpan,
} from '../telemetry/index.js';
import { recordDedupHit } from '../telemetry/dedup.js';

export type { RequestContext } from './request-context.js';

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

/** HLS segment or init file with `segmentSpans` off: served without spans (D14). */
function quietSegment(tel: Telemetry, subPath: unknown): boolean {
  return (
    !tel.settings.segmentSpans &&
    !(typeof subPath === 'string' && isPlaylist(subPath))
  );
}

/** Serve-span numbers: the response `Content-Length`, never headers or names. */
function servedBytes(
  opened: OpenedContent,
  range: { start: number; end?: number } | undefined,
): AttrInput {
  return {
    'filevora.delivery.range': Boolean(range),
    'filevora.bytes': range ? opened.end - opened.start + 1 : opened.total,
  };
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

const DESCRIPTION_STREAM_TIMEOUT_MS = 600_000;

const SUMMARY_BATCH_CAP = 20;

const NO_HLS = 'No HLS version. Process the file with preset video-hls.';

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

interface FileRow {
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

interface SessionRow {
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

interface PartRow {
  upload_session_id: string;
  part_number: number;
  etag: string;
  checksum: string | null;
  bytes: number;
  object_key: string;
  completed_at: string;
}

/**
 * The database opens on the first call, not when `createFiles` validates
 * configuration. Object bytes are in S3. Jobs wait on Redis for the worker.
 */
async function sharedDownloadProgress(
  fileId: string,
): Promise<{ received: number; total: number | null } | undefined> {
  const progress = await readProcessingProgress(fileId);
  if (progress.received === null && progress.ratio === null) return undefined;
  return {
    received: progress.received ?? 0,
    total: progress.total,
  };
}

function readJobFailure(reason: string | undefined): {
  code: string | null;
  message: string | null;
} {
  if (!reason) return { code: null, message: null };
  const match = /^([A-Z0-9_]+): ([\s\S]*)$/.exec(reason);
  if (!match?.[1]) return { code: 'FFMPEG_FAILED', message: reason };
  return { code: match[1], message: match[2] ?? reason };
}

/** Telemetry file kind of a MIME value that may still be unvalidated input. */
function telemetryKind(mime: unknown) {
  return typeof mime === 'string' ? fileKindOf(mime) : undefined;
}

/** Filter of `FileService.listEvents` (internal helpers share it). */
type EventListFilter = NonNullable<Parameters<FileService['listEvents']>[1]>;

/** Telemetry upload mode of an upload session transport. */
function sessionUploadMode(transport: string): 'chunked' | 'direct' {
  return transport.startsWith('s3-') ? 'direct' : 'chunked';
}

type UploadMetricMode = 'chunked' | 'direct' | 'url' | 'text';
/** `filevora.upload.mode` of a quota rejection (`transform` = derived files). */
type QuotaMetricMode = UploadMetricMode | 'transform';

/**
 * What an upload completion learned before it finished or failed, for the
 * upload metrics. Unset `mode` (the session was not found) records nothing;
 * `skip` marks an idempotent re-complete of a verified session.
 */
interface UploadProbe {
  mode?: UploadMetricMode;
  /** Epoch ms the upload started (session `created_at`, download start, call start). */
  startedAt?: number;
  skip?: boolean;
}

/**
 * `filevora.upload.count`, `.size` (success only), and `.duration` for one
 * upload completion (ADR 0037 D17). Never ids: only mode, outcome, code, kind.
 */
function recordUpload(
  tel: Telemetry,
  probe: UploadProbe,
  tenantId: string | undefined,
  result:
    { bytes: number; mime: string | null | undefined } | { error: unknown },
): void {
  const mode = probe.mode;
  if (!mode || probe.skip || !tel.metering) return;
  const failed = 'error' in result;
  const outcome = failed ? 'failed' : 'succeeded';
  tel.count('filevora.upload.count', 1, {
    'filevora.upload.mode': mode,
    'filevora.outcome': outcome,
    'filevora.error.code': failed ? metricErrorCode(result.error) : undefined,
    'filevora.tenant.id': tenantId,
  });
  if (!failed) {
    tel.record('filevora.upload.size', result.bytes, {
      'filevora.upload.mode': mode,
      'filevora.file.kind': fileKindOf(result.mime),
      'filevora.tenant.id': tenantId,
    });
  }
  if (probe.startedAt !== undefined && Number.isFinite(probe.startedAt)) {
    tel.record(
      'filevora.upload.duration',
      Math.max(0, Date.now() - probe.startedAt) / 1000,
      {
        'filevora.upload.mode': mode,
        'filevora.outcome': outcome,
        'filevora.tenant.id': tenantId,
      },
    );
  }
}

export class FileService {
  private sql: Sql | undefined;
  private sqlOpening: Promise<Sql> | undefined;
  private storage: StorageDriver | undefined;
  private storageReady = false;
  private secret: string | undefined;
  private worker: ChildProcess | undefined;
  private remoteProgress = new Map<
    string,
    { received: number; total: number | null }
  >();
  private remoteStops = new Set<AbortController>();
  /** In-flight URL imports; `close()` waits for them after aborting. */
  private remoteTasks = new Set<Promise<void>>();
  private archiveStreamLimiter: ArchiveStreamLimiter | undefined;

  constructor(readonly config: ResolvedConfig) {}

  /** Telemetry handle for this config (ADR 0037). A WeakMap lookup; the no-op when disabled. */
  private get tel(): Telemetry {
    return telemetryFor(this.config);
  }

  /**
   * `filevora.preset` only for a built-in or configured preset name. A name
   * from the request body is untrusted text until validated: an unknown one
   * is rejected and never recorded (05b privacy harness).
   */
  private knownPreset(name: unknown): string | undefined {
    return typeof name === 'string' && findPreset(name, this.config.presets)
      ? name
      : undefined;
  }

  /**
   * Operation span `filevora.<op>` (reused when one is active, D8). Adds the
   * caller's tenant, which the `recordTenant` gate drops by default.
   */
  private traced<T>(
    ctx: RequestContext | undefined,
    op: string,
    attrs: AttrInput | (() => AttrInput),
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.tel.operation(
      op,
      () => ({
        ...(typeof attrs === 'function' ? attrs() : attrs),
        'filevora.tenant.id': ctx?.principal?.tenantId,
      }),
      fn,
    );
  }

  /** `filevora.trash.operations` (D17): files affected by one trash operation. */
  private countTrash(
    operation: 'trash' | 'restore' | 'purge' | 'empty',
    reason: 'user' | 'retention' | 'expired',
    files: number,
    tenantId: string | undefined,
  ): void {
    const tel = this.tel;
    if (files <= 0 || !tel.metering) return;
    tel.count('filevora.trash.operations', files, {
      'filevora.trash.operation': operation,
      'filevora.trash.reason': reason,
      'filevora.tenant.id': tenantId,
    });
  }

  private async db(): Promise<Sql> {
    if (this.sql) return this.sql;
    this.ensureStorage();
    // Concurrent first calls share one open (one connection pool, one
    // startup migration and its `filevora.db.migrate` span). A failed open
    // is retried by the next call.
    this.sqlOpening ??= openBackend(this.config)
      .then((sql) => {
        this.sql = sql;
        this.secret = this.secretFor();
        return sql;
      })
      .finally(() => {
        this.sqlOpening = undefined;
      });
    return this.sqlOpening;
  }

  private ensureStorage(): void {
    this.storageReady = true;
  }

  private signingKeys(): string[] {
    if (this.config.signingSecrets.length > 0)
      return this.config.signingSecrets;
    return [this.secretFor()];
  }

  private archiveLimiter(): ArchiveStreamLimiter {
    if (this.archiveStreamLimiter) return this.archiveStreamLimiter;
    const max = this.config.archive.maxConcurrentPerTenant;
    const redisUrl = this.config.queue.redisUrl;
    this.archiveStreamLimiter = redisUrl
      ? createRedisArchiveStreamLimiter({ url: redisUrl, maxConcurrent: max })
      : createMemoryArchiveStreamLimiter(max);
    return this.archiveStreamLimiter;
  }

  private freshSalt(): string {
    return randomBytes(16).toString('base64url');
  }

  private secretFor(): string {
    if (this.secret) return this.secret;
    if (this.config.signingSecret) return this.config.signingSecret;
    if (this.config.env === 'test') return 'filevora-test-signing-secret';
    if (this.config.env === 'production') {
      throw fail('INVALID_CONFIG', {
        message: 'Set FILEVORA_SIGNING_SECRET.',
      });
    }
    return randomBytes(32).toString('base64url');
  }

  private async locateOriginal(
    assetId: string,
    ctx: RequestContext,
  ): Promise<{ row: FileRow | null; key: string }> {
    const sql = await this.db();
    const row = await sql.get<FileRow>(
      `SELECT * FROM files WHERE id = ? AND tenant_id = ? AND ${LIVE_FILE_PREDICATE}`,
      [assetId, ctx.principal.tenantId],
    );
    if (!row?.original_object_key) {
      throw fail('FILE_NOT_FOUND', {
        message: 'The asset was not found in the metadata database.',
        context: { assetId },
      });
    }
    return { row, key: row.original_object_key };
  }

  private async driver(): Promise<StorageDriver> {
    this.ensureStorage();
    if (this.storage) return this.storage;
    return this.s3();
  }

  private async uploadPercent(fileId: string): Promise<number | null> {
    try {
      const session = await (
        await this.db()
      ).get<{ id: string; part_count: number }>(
        'SELECT * FROM upload_sessions WHERE file_id = ?',
        [fileId],
      );
      if (!session?.part_count) return null;
      const parts = await (
        await this.db()
      ).all<PartRow>('SELECT * FROM upload_parts WHERE upload_session_id = ?', [
        session.id,
      ]);
      return Math.min(
        100,
        Math.round((parts.length / session.part_count) * 100),
      );
    } catch {
      return null;
    }
  }

  private async progressVersions(
    fileId: string,
    baseUrl: string,
    ctx: RequestContext,
  ): Promise<ProgressEvent['versions']> {
    const delivery = await this.mintDeliveryUrls(fileId, { baseUrl }, ctx);
    const versions: NonNullable<ProgressEvent['versions']> = {};
    if (delivery.original) {
      versions._original = {
        version: '_original',
        status: 'ready',
        url: delivery.original.url,
        mime: delivery.original.mimeType,
        bytes: delivery.original.bytes,
      };
    }
    for (const [name, variant] of Object.entries(delivery.variants)) {
      versions[name] = {
        version: name,
        status: 'ready',
        url: variant.url,
        mime: variant.mimeType,
        bytes: variant.bytes,
        ...(variant.hls ? { hls: variant.hls } : {}),
      };
    }
    return versions;
  }

  /**
   * File-exclusive objects. `contentId` null keeps the `{fileId}_` prefix
   * delete (the original is included even when the listing misses it).
   * A content id never sends a content key through that prefix delete.
   */
  private async deleteAssetObjects(
    tenantId: string,
    assetId: string,
    originalKey: string | null,
    contentId: string | null,
  ): Promise<{ bytesFreed: number }> {
    return deleteExclusiveFileObjects(await this.db(), await this.driver(), {
      tenantId,
      fileId: assetId,
      originalKey,
      contentId,
    });
  }

  /** Skip the delete when the key belongs to a content row. */
  private async deleteIfUnshared(
    key: string | null | undefined,
  ): Promise<void> {
    if (!key || !this.storage) return;
    if (await contentOwnsKey(await this.db(), key)) return;
    await this.storage.deleteObject(key).catch(() => undefined);
  }

  /**
   * Remove staged multipart parts in batches. A failed key still fails the
   * call, now as `STORAGE_UNAVAILABLE` (503, retryable) instead of the raw
   * driver error; a retry deletes the remaining parts (missing keys count as
   * deleted).
   */
  private async deleteUploadParts(
    storage: StorageDriver,
    keys: string[],
  ): Promise<void> {
    const result = await deleteKeys(storage, keys);
    if (result.errors.length > 0) {
      throw fail('STORAGE_UNAVAILABLE', {
        message: 'Could not delete the uploaded parts.',
      });
    }
  }

  async close(): Promise<void> {
    for (const stop of this.remoteStops) stop.abort();
    // An aborted import still records its outcome. Wait (bounded) so it does
    // not run after the database closed: `db()` would open it again, which
    // leaks a connection and recreates a removed SQLite directory.
    if (this.remoteTasks.size > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled([...this.remoteTasks]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 5_000);
          timer.unref();
        }),
      ]);
      clearTimeout(timer);
    }
    if (this.worker && !this.worker.killed) this.worker.kill('SIGTERM');
    await this.sql?.close();
    this.sql = undefined;
    await this.storage?.close?.();
    this.storage = undefined;
    await this.archiveStreamLimiter?.close();
    this.archiveStreamLimiter = undefined;
    await closeProcessingQueue({
      env: this.config.env,
      scope: queueScope(this.config),
    });
  }

  /**
   * Queue a job and, in embedded worker mode, start the child if one is not
   * already alive. `delayMs` is a test-only hold so crash recovery can be
   * observed. Image, video, audio, and PDF processors run in that worker.
   */
  async process(
    fileId: string,
    input: { delayMs?: number; transforms?: MediaTransform[] } = {},
    ctx: RequestContext,
  ): Promise<ProcessingJob> {
    return this.traced(
      ctx,
      'process.request',
      () => ({ 'filevora.file.id': fileId }),
      () => this.queueProcess(fileId, input, ctx),
    );
  }

  private async queueProcess(
    fileId: string,
    input: { delayMs?: number; transforms?: MediaTransform[] },
    ctx: RequestContext,
  ): Promise<ProcessingJob> {
    const record = await this.readFile(fileId, ctx);
    if (input.delayMs !== undefined && this.config.env !== 'test') {
      throw fail('INVALID_RECIPE', {
        message: 'delayMs is only available when env is test.',
      });
    }
    if (input.transforms) assertRecipe(input.transforms);
    // A file whose preset is only an HLS package re-runs it as an `hls` job.
    const hlsPreset =
      input.delayMs === undefined && !input.transforms
        ? findHlsOnlyPreset(
            record.preset || this.config.defaults.preset,
            this.config.presets,
          )
        : undefined;
    const type =
      input.delayMs !== undefined
        ? 'test.hold'
        : input.transforms
          ? 'recipe'
          : hlsPreset
            ? HLS_JOB_TYPE
            : 'preset';
    const now = nowIso();
    const sync = this.config.processing.mode === 'sync';
    const jobId = sync ? `inline_${fileId}` : createId('job');
    if (!sync && (type === 'preset' || type === HLS_JOB_TYPE)) {
      // The upload's automatic preset job uses the per-file id
      // `preset_${fileId}`. While it is still queued or running, join it: its
      // worker writes the final state. Once it has finished, BullMQ keeps the
      // id for a day and would silently drop a new job under it (the file then
      // stayed `queued` forever), so the explicit re-run gets its own id.
      const uploadJob = `preset_${fileId}`;
      if (
        await processingJobLive({
          env: this.config.env,
          redisUrl: this.config.queue.redisUrl,
          id: uploadJob,
          scope: queueScope(this.config),
        })
      ) {
        await (
          await this.db()
        ).run(
          `UPDATE files SET processing_state = 'queued', updated_at = ? WHERE id = ? AND processing_state = 'none'`,
          [now, fileId],
        );
        this.ensureWorker();
        return this.readJob(uploadJob, ctx);
      }
    }
    await this.dispatchMarkedQueued({
      id: jobId,
      fileId,
      tenantId: ctx.principal.tenantId,
      type,
      payload: hlsPreset
        ? hlsJobPayload({
            preset: hlsPreset.name,
            hls: await this.hlsOptionsFor(hlsPreset, fileId, ctx),
            // Like a `preset` job: a ready package is kept.
            onlyFailed: true,
          })
        : {
            schemaVersion: 1,
            ...(input.delayMs === undefined ? {} : { delayMs: input.delayMs }),
            ...(input.transforms ? { transforms: input.transforms } : {}),
          },
      maxAttempts: this.config.queue.maxAttempts,
      requestedBy: ctx.principal.id,
    });
    return {
      id: jobId,
      fileId,
      tenantId: ctx.principal.tenantId,
      type,
      state: this.config.processing.mode === 'sync' ? 'succeeded' : 'queued',
      attempts: 0,
      maxAttempts: this.config.queue.maxAttempts,
      schemaVersion: 1,
      errorCode: null,
      errorMessage: null,
      result: null,
      createdAt: now,
      updatedAt: now,
      runAfter: now,
    };
  }

  /**
   * Authorize a browser or client to upload straight to S3.
   * `single` is one presigned PUT. `multipart` is a resumable part list.
   * The host still proxies chunked uploads through writePart. Direct upload is the S3 grant.
   */
  async createDirectUpload(
    input: {
      filename: string;
      mimeType: string;
      bytes: number;
      mode?: 'single' | 'multipart';
      preset?: string;
      describe?: boolean;
      metadata?: Record<string, string>;
      attrs?: Record<string, string>;
      onDuplicate?: DedupMode;
      parentId?: string | null;
    },
    ctx: RequestContext,
  ): Promise<DirectUploadGrant> {
    return this.traced(
      ctx,
      'upload.create',
      () => ({
        'filevora.upload.mode': 'direct',
        'filevora.file.kind': telemetryKind(input?.mimeType),
        'filevora.preset': this.knownPreset(input?.preset),
        'filevora.bytes': input?.bytes,
      }),
      () => this.grantDirectUpload(input, ctx),
    );
  }

  /**
   * Process ceiling, tightened by `policy.maxFileBytes` when the host sends it.
   * An omitted policy field keeps `defaults.maxFileBytes`.
   */
  private maxFileBytesFor(ctx: RequestContext): number {
    return Math.min(
      this.config.defaults.maxFileBytes,
      ctx.policy?.maxFileBytes ?? Number.POSITIVE_INFINITY,
    );
  }

  /** Policy preset wins so the plan, not the client body, chooses the encode. */
  private presetName(
    ctx: RequestContext,
    requested: string | undefined,
  ): string {
    const preset =
      ctx.policy?.preset ?? requested ?? this.config.defaults.preset;
    assertKnownPreset(preset, this.config.presets);
    return preset;
  }

  /**
   * `policy.describe` is the host decision. True forces a description.
   * False refuses one. Absent keeps the body and the process default.
   */
  private wantsDescribe(
    ctx: RequestContext,
    requested: boolean | undefined,
  ): boolean {
    if (ctx.policy?.describe === false) return false;
    if (ctx.policy?.describe === true) return describeIntent(true, this.config);
    return describeIntent(requested, this.config);
  }

  private async grantDirectUpload(
    input: Parameters<FileService['createDirectUpload']>[0],
    ctx: RequestContext,
  ): Promise<DirectUploadGrant> {
    assertUploadFields(input);
    if (!Number.isInteger(input.bytes) || input.bytes < 1) {
      throw fail('FILE_TOO_LARGE', {
        message: 'bytes must be a positive integer.',
      });
    }
    const maxFileBytes = this.maxFileBytesFor(ctx);
    if (input.bytes > maxFileBytes) {
      throw fail('FILE_TOO_LARGE', {
        message: `The file is larger than the ${maxFileBytes} byte limit.`,
      });
    }
    const filename = sanitizeFilename(input.filename);
    const mimeType = input.mimeType;
    if (!mimeAllowed(mimeType, this.config.defaults.allowedMimeTypes)) {
      throw fail('UNSUPPORTED_MIME', { context: { detectedType: mimeType } });
    }
    const wanted = this.wantsDescribe(ctx, input.describe);
    const mode =
      input.mode ??
      (input.bytes >= this.config.storage.s3.multipartThresholdBytes
        ? 'multipart'
        : 'single');
    const now = nowIso();
    const fileId = createId('file');
    this.tel.setAttributes({ 'filevora.file.id': fileId });
    const displayName = storedDisplayName(input.filename, filename, fileId);
    const sessionId = createId('upl');
    const partSize = this.config.upload.chunkBytes;
    const partCount = mode === 'single' ? 1 : Math.ceil(input.bytes / partSize);
    if (partCount > 10_000) throw fail('FILE_TOO_LARGE');
    const expiresAt = addSeconds(now, this.config.upload.ttlSeconds);
    const key = assetObjectKey(
      ctx.principal.tenantId,
      fileId,
      'original',
      extensionForMime(mimeType),
    );
    const preset = this.presetName(ctx, input.preset);
    const hostMeta = hostMetadataJson({
      ...(input.attrs ?? input.metadata ?? {}),
      ...(input.onDuplicate ? { filevoraOnDuplicate: input.onDuplicate } : {}),
    });
    const sql = await this.db();
    const reservedOwner = this.quotaOwnerId(ctx);
    await sql.transaction(async () => {
      const parentId = await this.parentForNewFile(sql, ctx, input.parentId);
      await this.assertQuota(ctx, input.bytes, {
        sql,
        ownerId: reservedOwner,
        mode: 'direct',
      });
      await sql.run(
        `INSERT INTO files (
          id, tenant_id, owner_id, original_name, display_name, parent_id, declared_mime, detected_mime, bytes, checksum,
          original_object_key, visibility, upload_state, processing_state, preset, metadata_json,
          pinned, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, 'private', 'authorized', 'none', ?, ?, 0, ?, ?, NULL)`,
        [
          fileId,
          ctx.principal.tenantId,
          reservedOwner,
          filename,
          displayName,
          parentId,
          mimeType,
          input.bytes,
          preset,
          hostMeta,
          now,
          now,
        ],
      );
      await sql.run('UPDATE files SET url_salt = ? WHERE id = ?', [
        this.freshSalt(),
        fileId,
      ]);
      await sql.run(
        `INSERT INTO upload_sessions (
          id, file_id, tenant_id, owner_id, status, transport, part_size, declared_bytes, part_count,
          expires_at, idempotency_key, declared_mime, filename, preset, metadata_json, checksum, created_at
        ) VALUES (?, ?, ?, ?, 'authorized', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          sessionId,
          fileId,
          ctx.principal.tenantId,
          ctx.principal.id,
          mode === 'single' ? 's3-put' : 's3-multipart',
          mode === 'single' ? input.bytes : partSize,
          input.bytes,
          partCount,
          expiresAt,
          null,
          mimeType,
          filename,
          preset,
          hostMeta,
          null,
          now,
        ],
      );
    });
    await this.bumpUsageCache(ctx.principal.tenantId);
    if (wanted) await this.markDescribe(fileId);
    const storage = await this.s3();
    const grant = this.config.storage.s3.uploadGrantTtlSeconds;
    if (mode === 'single') {
      await sql.run('UPDATE upload_sessions SET object_key = ? WHERE id = ?', [
        key,
        sessionId,
      ]);
      const signed = await storage.signPutObject?.({
        key,
        contentType: mimeType,
        contentLength: input.bytes,
        expiresInSeconds: grant,
      });
      if (!signed) {
        throw fail('STORAGE_UNAVAILABLE', {
          message: 'S3 did not sign the upload.',
        });
      }
      return {
        mode,
        uploadId: sessionId,
        fileId,
        key,
        expiresAt: signed.expiresAt,
        url: signed.url,
        headers: signed.headers,
      };
    }
    const upload = await storage.createMultipartUpload?.({
      key,
      contentType: mimeType,
    });
    if (!upload) {
      throw fail('STORAGE_UNAVAILABLE', {
        message: 'S3 did not open a multipart upload.',
      });
    }
    await sql.run(
      'UPDATE upload_sessions SET storage_upload_id = ?, object_key = ? WHERE id = ?',
      [upload.uploadId, key, sessionId],
    );
    const parts: Array<{ partNumber: number; url: string; expiresAt: string }> =
      [];
    for (let partNumber = 1; partNumber <= partCount; partNumber += 1) {
      const signed = await storage.signUploadPart?.({
        key,
        uploadId: upload.uploadId,
        partNumber,
        expiresInSeconds: grant,
      });
      if (!signed) {
        throw fail('STORAGE_UNAVAILABLE', {
          message: 'S3 did not sign an upload part.',
        });
      }
      parts.push({
        partNumber,
        url: signed.url,
        expiresAt: signed.expiresAt,
      });
    }
    return {
      mode,
      uploadId: sessionId,
      fileId,
      key,
      multipartUploadId: upload.uploadId,
      partSize,
      parts,
      expiresAt,
    };
  }

  /** Head the S3 object, verify it, and start the normal processing pipeline. */
  async completeDirectUpload(
    sessionId: string,
    input: {
      parts?: Array<{ partNumber: number; etag: string }>;
      describe?: boolean;
      onDuplicate?: DedupMode;
    },
    ctx: RequestContext,
  ): Promise<FileRecord> {
    return this.traced(
      ctx,
      'upload.complete',
      { 'filevora.upload.mode': 'direct' },
      () =>
        this.meteredUpload(ctx, (probe) =>
          this.verifyDirectUpload(sessionId, input, ctx, probe),
        ),
    );
  }

  /**
   * Run one upload completion and record the upload metrics (D17). The probe
   * exists only while a meter is registered; with none this is a direct call.
   */
  private async meteredUpload(
    ctx: RequestContext,
    run: (probe: UploadProbe | undefined) => Promise<FileRecord>,
    known?: UploadProbe,
  ): Promise<FileRecord> {
    if (!this.tel.metering) return run(undefined);
    const probe: UploadProbe = { ...known };
    const tenantId = ctx.principal?.tenantId;
    try {
      const record = await run(probe);
      recordUpload(this.tel, probe, tenantId, {
        bytes: record.bytes,
        mime: record.detectedMime,
      });
      return record;
    } catch (error) {
      recordUpload(this.tel, probe, tenantId, { error });
      throw error;
    }
  }

  private async verifyDirectUpload(
    sessionId: string,
    input: {
      parts?: Array<{ partNumber: number; etag: string }>;
      describe?: boolean;
      onDuplicate?: DedupMode;
    },
    ctx: RequestContext,
    probe?: UploadProbe,
  ): Promise<FileRecord> {
    const session = await this.requireSession(sessionId, ctx.principal);
    this.tel.setAttributes({ 'filevora.file.id': session.file_id });
    const onDuplicate =
      input.onDuplicate ?? this.dedupOnDuplicateFromMeta(session.metadata_json);
    if (probe) {
      probe.mode = 'direct';
      probe.startedAt = Date.parse(session.created_at);
      // A second complete of a verified session is the same upload: the
      // first one was already counted (same rule as `assembleUpload`).
      probe.skip = session.status === 'verified';
    }
    if (this.wantsDescribe(ctx, input.describe)) {
      await this.markDescribe(session.file_id);
    } else if (input.describe === false || ctx.policy?.describe === false) {
      await (
        await this.db()
      ).run(
        `UPDATE files SET describe_requested = 0, description_status = NULL, updated_at = ? WHERE id = ?`,
        [nowIso(), session.file_id],
      );
    }
    await this.assertSessionOpen(session);
    if (session.transport === 's3-multipart') {
      return this.completeS3(session, input, ctx);
    }
    if (session.transport !== 's3-put' || !session.object_key) {
      throw fail('INVALID_CONFIG', {
        message: 'This session is not a direct S3 upload.',
      });
    }
    const storage = await this.s3();
    const head = await storage.headObject(session.object_key);
    if (!head) {
      throw fail('UPLOAD_PART_MISSING', {
        message: 'The object is not in the bucket yet.',
      });
    }
    if (head.bytes !== session.declared_bytes) {
      throw fail('UPLOAD_SIZE_MISMATCH');
    }
    let bytes = Buffer.from(
      await readAll(await storage.getObject(session.object_key)),
    );
    let objectKey = session.object_key;
    const stripped = stripImageMetadata(bytes, this.config.safety.exif);
    if (stripped.byteLength !== bytes.byteLength || stripped !== bytes) {
      const changed = Buffer.from(stripped);
      if (!changed.equals(bytes)) {
        const sql = await this.db();
        objectKey = await putReplacingSharedKey(sql, storage, {
          tenantId: session.tenant_id,
          fileId: session.file_id,
          key: session.object_key,
          body: changed,
          contentType: session.declared_mime,
          extension: extensionForMime(session.declared_mime),
        });
        bytes = changed;
      }
    }
    const detected = await this.tel.span(
      'filevora.upload.sniff',
      {},
      (span) => {
        const sniffed = sniffMime(bytes.subarray(0, 64));
        if (!sniffed) {
          throw fail('UNSUPPORTED_MIME', {
            message: 'The uploaded bytes did not match a supported type.',
          });
        }
        span.set({ 'filevora.file.kind': fileKindOf(sniffed) });
        if (
          sniffed !== session.declared_mime &&
          !compatibleMime(session.declared_mime, sniffed)
        ) {
          throw fail('MIME_MISMATCH', {
            context: { declared: session.declared_mime, detected: sniffed },
          });
        }
        if (!mimeAllowed(sniffed, this.config.defaults.allowedMimeTypes)) {
          throw fail('UNSUPPORTED_MIME', {
            context: { detectedType: sniffed },
          });
        }
        return sniffed;
      },
    );
    this.tel.setAttributes({
      'filevora.file.kind': fileKindOf(detected),
      'filevora.bytes': bytes.byteLength,
    });
    const now = nowIso();
    const checksum = sha256(bytes);
    const sql = await this.db();
    const skipQuota = await this.shouldSkipQuotaForReturnExisting(ctx, sql, {
      fileId: session.file_id,
      ownerId: session.owner_id,
      checksum,
      bytes: bytes.byteLength,
      detectedMime: detected,
      onDuplicate,
    });
    await sql.transaction(async () => {
      if (!skipQuota) {
        await this.assertQuota(ctx, bytes.byteLength, {
          sql,
          excludeFileId: session.file_id,
          mode: 'direct',
        });
      }
      await sql.run(
        `UPDATE files SET detected_mime = ?, bytes = ?, checksum = ?, original_object_key = ?, upload_state = 'verified', updated_at = ? WHERE id = ?`,
        [detected, bytes.byteLength, checksum, objectKey, now, session.file_id],
      );
      await sql.run('UPDATE upload_sessions SET status = ? WHERE id = ?', [
        'verified',
        session.id,
      ]);
    });
    if (
      await this.acceptOriginal(
        session.file_id,
        objectKey,
        detected,
        bytes.byteLength,
        bytes,
      )
    ) {
      const deduped = await this.runDedupIfConfigured(
        {
          fileId: session.file_id,
          checksum,
          bytes: bytes.byteLength,
          detectedMime: detected,
          tempObjectKey: objectKey,
          onDuplicate,
        },
        ctx,
      );
      if (deduped) {
        await this.bumpUsageCache(ctx.principal.tenantId);
        return deduped;
      }
      const queued = await this.enqueuePreset(session.file_id, detected, ctx);
      if (!queued) {
        await this.queueWebhook(session.file_id, ctx, 'upload.completed');
      }
    }
    await this.finishDescribe(session.file_id);
    await this.bumpUsageCache(ctx.principal.tenantId);
    return this.readFile(session.file_id, ctx);
  }

  /**
   * Merge PDF assets into one new PDF. The sources stay in place.
   * `parentId` uses the same folder gate as other asset inserts.
   */
  async mergePdfs(
    assetIds: string[],
    ctx: RequestContext,
    describe?: boolean,
    parentId?: string | null,
  ): Promise<{ fileId: string; jobId: string; sourceFileIds: string[] }> {
    return this.traced(
      ctx,
      'process.request',
      () => ({
        'filevora.count': Array.isArray(assetIds) ? assetIds.length : undefined,
      }),
      () => this.queuePdfMerge(assetIds, ctx, describe, parentId),
    );
  }

  private async queuePdfMerge(
    assetIds: string[],
    ctx: RequestContext,
    describe?: boolean,
    parentId?: string | null,
  ): Promise<{ fileId: string; jobId: string; sourceFileIds: string[] }> {
    if (assetIds.length < 2 || assetIds.length > 20) {
      throw fail('TRANSFORM_REJECTED', {
        message: 'Merge needs between 2 and 20 PDF files.',
        context: {
          field: 'fileIds',
          reason: 'Merge needs between 2 and 20 PDF assets.',
          detectedType: 'application/pdf',
          validOperations: ['pdf.text', 'pdf.pages', 'pdf.removePages'],
        },
      });
    }
    let estimateBytes = 0;
    for (const assetId of assetIds) {
      const record = await this.readFile(assetId, ctx);
      if (record.detectedMime !== 'application/pdf') {
        throw fail('TRANSFORM_REJECTED', {
          message: `File ${assetId} is not a PDF.`,
          context: {
            field: 'fileIds',
            reason: `File ${assetId} is ${record.detectedMime ?? 'unknown'}.`,
            detectedType: record.detectedMime,
            validOperations: ['pdf.text', 'pdf.pages', 'pdf.removePages'],
          },
        });
      }
      estimateBytes += record.bytes;
    }
    const assetId = createId('file');
    const jobId =
      this.config.processing.mode === 'sync'
        ? `inline_${assetId}`
        : createId('job');
    const quota = quotaJobFields(this.resolvedQuota(ctx));
    await this.insertQueuedPdf(assetId, 'merged.pdf', ctx, estimateBytes, {
      parentId,
    });
    await this.bumpUsageCache(ctx.principal.tenantId);
    if (this.wantsDescribe(ctx, describe)) await this.markDescribe(assetId);
    await this.dispatchJob({
      id: jobId,
      fileId: assetId,
      tenantId: ctx.principal.tenantId,
      type: 'pdf.merge',
      payload: {
        schemaVersion: 1,
        sourceIds: assetIds,
        quota,
        ownerId: this.quotaOwnerId(ctx),
      },
      maxAttempts: 1,
      requestedBy: ctx.principal.id,
    });
    return { fileId: assetId, jobId, sourceFileIds: assetIds };
  }

  /**
   * Split one PDF into new assets, one per page range.
   * `parentId` uses the same folder gate as other asset inserts.
   */
  async splitPdf(
    assetId: string,
    ranges: number[][],
    ctx: RequestContext,
    describe?: boolean,
    parentId?: string | null,
  ): Promise<{
    sourceFileId: string;
    fileIds: string[];
    jobId: string;
  }> {
    return this.traced(
      ctx,
      'process.request',
      () => ({
        'filevora.file.id': assetId,
        'filevora.count': Array.isArray(ranges) ? ranges.length : undefined,
      }),
      () => this.queuePdfSplit(assetId, ranges, ctx, describe, parentId),
    );
  }

  private async queuePdfSplit(
    assetId: string,
    ranges: number[][],
    ctx: RequestContext,
    describe?: boolean,
    parentId?: string | null,
  ): Promise<{
    sourceFileId: string;
    fileIds: string[];
    jobId: string;
  }> {
    const source = await this.readFile(assetId, ctx);
    if (source.detectedMime !== 'application/pdf') {
      throw fail('TRANSFORM_REJECTED', {
        message: 'Split applies to PDF assets.',
        context: {
          field: 'assetId',
          reason: `Asset ${assetId} is ${source.detectedMime ?? 'unknown'}.`,
          detectedType: source.detectedMime,
          validOperations: ['pdf.text', 'pdf.pages', 'pdf.removePages'],
        },
      });
    }
    if (ranges.length < 1 || ranges.length > 20) {
      throw fail('TRANSFORM_REJECTED', {
        message: 'Split needs between 1 and 20 page ranges.',
        context: {
          field: 'ranges',
          reason: 'Split needs between 1 and 20 page ranges.',
          detectedType: 'application/pdf',
          validOperations: ['pdf.text', 'pdf.pages', 'pdf.removePages'],
        },
      });
    }
    const assetIds = ranges.map(() => createId('file'));
    const wanted = this.wantsDescribe(ctx, describe);
    const quota = quotaJobFields(this.resolvedQuota(ctx));
    const perPiece =
      ranges.length > 0
        ? Math.ceil(source.bytes / ranges.length)
        : source.bytes;
    // One transaction so a mid-loop quota failure cannot leave orphan reserved rows.
    const sql = await this.db();
    await sql.transaction(async () => {
      for (const id of assetIds) {
        await this.insertQueuedPdf(id, 'split.pdf', ctx, perPiece, {
          sql,
          parentId,
        });
      }
    });
    await this.bumpUsageCache(ctx.principal.tenantId);
    for (const id of assetIds) {
      if (wanted) await this.markDescribe(id);
    }
    const jobId =
      this.config.processing.mode === 'sync'
        ? `inline_${assetId}`
        : createId('job');
    await this.dispatchJob({
      id: jobId,
      fileId: assetId,
      tenantId: ctx.principal.tenantId,
      type: 'pdf.split',
      payload: {
        schemaVersion: 1,
        outputs: assetIds.map((id, index) => ({
          assetId: id,
          pages: ranges[index] ?? [],
        })),
        quota,
        ownerId: this.quotaOwnerId(ctx),
      },
      maxAttempts: 1,
      requestedBy: ctx.principal.id,
    });
    return { sourceFileId: assetId, fileIds: assetIds, jobId };
  }

  private async insertQueuedPdf(
    id: string,
    name: string,
    ctx: RequestContext,
    reserveBytes = 0,
    opts?: { sql?: Sql; parentId?: string | null },
  ): Promise<void> {
    const now = nowIso();
    const reservedOwner = this.quotaOwnerId(ctx);
    const displayName = displayNameForInsert(name, id);
    const write = async (sql: Sql) => {
      const parentId = await this.parentForNewFile(sql, ctx, opts?.parentId);
      if (reserveBytes > 0) {
        await this.assertQuota(ctx, reserveBytes, {
          sql,
          ownerId: reservedOwner,
          mode: 'transform',
        });
      }
      await sql.run(
        `INSERT INTO files (
          id, tenant_id, owner_id, original_name, display_name, parent_id, declared_mime, detected_mime, bytes, checksum,
          original_object_key, visibility, upload_state, processing_state, preset, metadata_json,
          pinned, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'application/pdf', 'application/pdf', ?, NULL, NULL, 'private', 'verified', 'queued', ?, '{}', 0, ?, ?, NULL)`,
        [
          id,
          ctx.principal.tenantId,
          reservedOwner,
          name,
          displayName,
          parentId,
          reserveBytes,
          'pdf-text',
          now,
          now,
        ],
      );
      await sql.run('UPDATE files SET url_salt = ? WHERE id = ?', [
        this.freshSalt(),
        id,
      ]);
    };
    if (opts?.sql) {
      await write(opts.sql);
      return;
    }
    const sql = await this.db();
    await sql.transaction(async () => write(sql));
  }

  /**
   * Queue a transform and return immediately. `replace` defaults to false and
   * creates a new asset id. Pass `replace: true` to overwrite the existing
   * asset id in place.
   */
  async transform(
    assetId: string,
    input: TransformRequest,
    ctx: RequestContext,
  ): Promise<TransformLaunch> {
    return this.traced(
      ctx,
      'process.request',
      () => ({
        'filevora.file.id': assetId,
        'filevora.preset': this.knownPreset(
          isRecord(input) ? input.preset : undefined,
        ),
      }),
      () => this.queueTransform(assetId, input, ctx),
    );
  }

  private async queueTransform(
    assetId: string,
    input: TransformRequest,
    ctx: RequestContext,
  ): Promise<TransformLaunch> {
    const raw = isRecord(input) ? input : {};
    const webhook = webhookRequest(raw.webhook);
    const body = withoutWebhook(raw);
    const located = await this.locateOriginal(assetId, ctx);
    const prefix = await (
      await this.driver()
    ).getObjectRange(located.key, 0, 63);
    const detected = sniffMime(prefix);
    this.tel.setAttributes({ 'filevora.file.kind': telemetryKind(detected) });
    if (!detected) {
      throw fail('TRANSFORM_REJECTED', {
        message: 'The original file did not match a supported type.',
        context: {
          field: 'operations',
          reason: 'The original bytes did not match image, video, or PDF.',
          detectedType: null,
          validOperations: [],
          validPresets: [],
        },
      });
    }
    const expanded = expandTransform(
      body,
      detected,
      this.config.presets,
      this.config.defaults.thumbnailWidth,
    );
    if (expanded.mode === 'versions') {
      const now = nowIso();
      // A lone `video.hls` (or an HLS-only preset) is its own job type; the
      // transform's options travel on the job, so a retry encodes the same.
      // It gets its own job id in sync mode too: a later reprocess reads the
      // options back from that row (`inline_{fileId}` keeps its first type
      // and descriptor).
      const hlsOnly = isHlsOnlyPreset(expanded.preset);
      const jobId =
        this.config.processing.mode === 'sync' && !hlsOnly
          ? `inline_${assetId}`
          : createId('job');
      await (
        await this.db()
      ).run(
        `UPDATE files SET preset = ?, processing_state = 'queued', updated_at = ? WHERE id = ?`,
        [expanded.preset.name, now, assetId],
      );
      if (this.config.processing.mode !== 'sync') {
        await removeProcessingJob({
          env: this.config.env,
          redisUrl: this.config.queue.redisUrl,
          id: `preset_${assetId}`,
          scope: queueScope(this.config),
        });
      }
      await this.dispatchJob({
        id: jobId,
        fileId: assetId,
        tenantId: ctx.principal.tenantId,
        type: hlsOnly ? HLS_JOB_TYPE : 'preset',
        payload: hlsOnly
          ? hlsJobPayload({
              preset: expanded.preset.name,
              hls: hlsPresetOptions(expanded.preset),
              // A transform always encodes a new package.
              onlyFailed: false,
            })
          : {
              schemaVersion: 1,
              preset: expanded.preset.name,
              ...(expanded.preset.name === 'frames' ||
              expanded.preset.name === 'pdf-stills' ||
              expanded.preset.name === 'audio-tools' ||
              expanded.preset.name === HLS_TRANSFORM_PRESET
                ? { outputs: expanded.preset.outputs }
                : {}),
              // An HLS transform always encodes a new package (other options
              // than the stored one are the usual reason to send it).
              ...(publishesHls(expanded.preset) ? { onlyFailed: false } : {}),
            },
        maxAttempts: this.config.queue.maxAttempts,
        requestedBy: ctx.principal.id,
      });
      return {
        launched: true,
        jobId,
        fileId: assetId,
        sourceFileId: assetId,
        replace: false,
      };
    }
    const config = {
      replace: expanded.replace,
      operations: expanded.operations,
    };
    const bounds = await measureOriginal(
      await this.driver(),
      located.key,
      detected,
      this.config.processing.ffprobePath,
    );
    assertTransformFits(config.operations, detected, bounds);
    const replace = config.replace === true;
    const targetId = replace ? assetId : createId('file');
    const now = nowIso();
    const jobId =
      this.config.processing.mode === 'sync'
        ? `inline_${targetId}`
        : createId('job');
    const metadata = {
      ...(located.row ? safeMeta(located.row.metadata_json) : {}),
      filevoraJobId: jobId,
      filevoraTransform: '1',
      ...(await this.checkedWebhook(webhook)),
    };
    const quota = quotaJobFields(this.resolvedQuota(ctx));
    const reservedOwner = this.quotaOwnerId(ctx);
    const reserveBytes = located.row?.bytes ?? 0;
    const sourceName = located.row?.original_name ?? 'transform';
    if (!replace) {
      const displayName = displayNameForInsert(sourceName, targetId);
      const sql = await this.db();
      await sql.transaction(async () => {
        if (reserveBytes > 0) {
          await this.assertQuota(ctx, reserveBytes, {
            sql,
            ownerId: reservedOwner,
            mode: 'transform',
          });
        }
        await sql.run(
          `INSERT INTO files (
            id, tenant_id, owner_id, original_name, display_name, parent_id, declared_mime, detected_mime, bytes, checksum,
            original_object_key, visibility, upload_state, processing_state, preset, metadata_json,
            pinned, created_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL, 'private', 'verified', 'queued', ?, ?, 0, ?, ?, NULL)`,
          [
            targetId,
            ctx.principal.tenantId,
            reservedOwner,
            sourceName,
            displayName,
            detected,
            detected,
            reserveBytes,
            this.config.defaults.preset,
            JSON.stringify(metadata),
            now,
            now,
          ],
        );
        await sql.run('UPDATE files SET url_salt = ? WHERE id = ?', [
          this.freshSalt(),
          targetId,
        ]);
      });
      await this.bumpUsageCache(ctx.principal.tenantId);
    } else {
      await (
        await this.db()
      ).run(
        `UPDATE files SET processing_state = 'queued', metadata_json = ?, updated_at = ? WHERE id = ?`,
        [JSON.stringify(metadata), now, targetId],
      );
    }
    if (this.config.processing.mode !== 'sync') {
      await removeProcessingJob({
        env: this.config.env,
        redisUrl: this.config.queue.redisUrl,
        id: `preset_${assetId}`,
        scope: queueScope(this.config),
      });
    }
    await this.dispatchJob({
      id: jobId,
      fileId: targetId,
      tenantId: ctx.principal.tenantId,
      type: 'transform',
      payload: {
        schemaVersion: 1,
        sourceFileId: assetId,
        sourceKey: located.key,
        mime: detected,
        operations: config.operations,
        quota,
        ownerId: reservedOwner,
      },
      maxAttempts: 1,
      requestedBy: ctx.principal.id,
    });
    return {
      launched: true,
      jobId,
      fileId: targetId,
      sourceFileId: assetId,
      replace,
    };
  }

  async touch(fileId: string, ctx: RequestContext): Promise<void> {
    await this.readFile(fileId, ctx);
    const now = nowIso();
    await (
      await this.db()
    ).run('UPDATE files SET last_touch_at = ?, updated_at = ? WHERE id = ?', [
      now,
      now,
      fileId,
    ]);
  }

  async retentionSweep(opts: { dryRun?: boolean } = {}, ctx: RequestContext) {
    return this.traced(ctx, 'retention.run', {}, async () => {
      const report = await this.runRetentionCleanup({
        dryRun: opts.dryRun,
        tenantId: ctx.principal.tenantId,
        actorId: ctx.principal.id,
      });
      this.tel.setAttributes({ 'filevora.count': report.items.length });
      return report;
    });
  }

  /**
   * Cross-tenant retention + expired-trash sweep for the worker scheduler.
   * Uses purgeFile so audit rows and file.trashed / file.purged webhooks fire.
   */
  async retentionCleanupAll(opts: { dryRun?: boolean } = {}) {
    return this.traced(undefined, 'retention.run', {}, async () => {
      const report = await this.runRetentionCleanup({
        dryRun: opts.dryRun,
        actorId: 'system',
      });
      this.tel.setAttributes({ 'filevora.count': report.items.length });
      return report;
    });
  }

  private async runRetentionCleanup(input: {
    dryRun?: boolean;
    /** When set, only that tenant; omit for every tenant (worker). */
    tenantId?: string;
    actorId: string;
  }) {
    const storage = await this.driver();
    const sql = await this.db();
    const report = await runCleanup({
      sql,
      storage,
      retention: this.config.retention,
      uploadTtlSeconds: this.config.upload.ttlSeconds,
      ...(input.tenantId ? { tenantId: input.tenantId } : {}),
      hlsPresetNames: combinedHlsPresetNames(this.config.presets),
      purgeEmbeddings: true,
      dryRun: Boolean(input.dryRun),
      // No `remove` hook: cleanup deletes orphans through `storage` in batches.
      purgeAsset: async (row, reason) => {
        const tenantId = input.tenantId ?? row.tenant_id;
        if (!tenantId) return false;
        const full = await sql.get<FileRow>(
          `SELECT * FROM files WHERE id = ? AND tenant_id = ? AND ${NOT_TOMBSTONE_PREDICATE}`,
          [row.id, tenantId],
        );
        if (!full) return false;
        const fromTrash = Boolean(full.trashed_at);
        const purged = await this.purgeFile(
          full,
          { id: input.actorId, tenantId },
          fromTrash ? 'file.purge' : 'file.delete',
          { retention: true, reason },
          fromTrash ? { requireExpired: true, now: nowIso() } : {},
        );
        // Expired trash purged by the sweep is `expired`; a live file
        // removed by a retention rule is `retention`.
        if (purged) {
          this.countTrash(
            'purge',
            fromTrash ? 'expired' : 'retention',
            1,
            tenantId,
          );
        }
        return purged !== false;
      },
      trashForRetention: async (row, purgeAfterIso) => {
        const tenantId = input.tenantId ?? row.tenant_id;
        if (!tenantId) return false;
        const stamp = nowIso();
        const salt = this.freshSalt();
        await sql.run(
          `UPDATE files SET trashed_at = ?, purge_after = ?, trash_reason = ?,
            trashed_by = NULL, url_salt = ?, updated_at = ?
           WHERE id = ? AND tenant_id = ? AND ${LIVE_FILE_PREDICATE}`,
          [
            stamp,
            purgeAfterIso,
            'retention' satisfies TrashReason,
            salt,
            stamp,
            row.id,
            tenantId,
          ],
        );
        const updated = await sql.get<FileRow>(
          'SELECT * FROM files WHERE id = ?',
          [row.id],
        );
        // Concurrent trash won (or row vanished): do not audit or count as trashed.
        if (!updated || updated.url_salt !== salt) return false;
        this.countTrash('trash', 'retention', 1, tenantId);
        await this.audit(
          sql,
          { id: input.actorId, tenantId },
          row.id,
          'file.trash',
          {
            trashReason: 'retention',
            purgeAfter: purgeAfterIso,
          },
        );
        await invalidateDeliveryCache(updated.tenant_id, updated.id);
        await this.bumpUsageCache(updated.tenant_id);
        // Same delivery + job interruption as user trash (salt already rotated above).
        await this.cancelJobsForTrashedFile(updated, {
          principal: { id: input.actorId, tenantId },
        });
        await this.queueTrashWebhook(
          row.id,
          { principal: { id: input.actorId, tenantId } },
          'file.trashed',
          { trashReason: 'retention', purgeAfter: purgeAfterIso },
        );
        return true;
      },
    });
    const archiveCleanup = await cleanupExpiredArchives({
      sql,
      storage,
      dryRun: Boolean(input.dryRun),
      ...(input.tenantId ? { tenantId: input.tenantId } : {}),
    });
    if (!input.dryRun) {
      const { reconcileJobsAndEvents } = await import('../jobs/reconcile.js');
      await reconcileJobsAndEvents({ sql, config: this.config }).catch(
        () => undefined,
      );
    }
    return { ...report, ...archiveCleanup };
  }

  async normalize(
    fileId: string,
    input: {
      kind: 'tabular' | 'pdf';
      schema?: {
        columns: Record<string, import('../types/index.js').NormalizeColumn>;
      };
      invalidRows?: 'collect' | 'fail';
      sheet?: string;
    },
    ctx: RequestContext,
  ) {
    const record = await this.readFile(fileId, ctx);
    const row = await (
      await this.db()
    ).get<FileRow>('SELECT * FROM files WHERE id = ? AND tenant_id = ?', [
      fileId,
      ctx.principal.tenantId,
    ]);
    if (!row?.original_object_key) throw fail('NOT_FOUND');
    const bytes = Buffer.from(
      await readAll(
        await (await this.driver()).getObject(row.original_object_key),
      ),
    );
    let body: Record<string, unknown>;
    if (input.kind === 'pdf' || row.detected_mime === 'application/pdf') {
      const pdf = readPdf(bytes);
      const preview = await renderPdfFirstPage(bytes);
      let previewBody: Record<string, unknown> = {
        available: false,
        code: 'PROCESSOR_UNAVAILABLE' as const,
      };
      if (preview.available) {
        const previewId = createId('variant');
        const previewKey = assetObjectKey(
          ctx.principal.tenantId,
          fileId,
          'page-1',
          'png',
        );
        await (
          await this.driver()
        ).putObject({
          key: previewKey,
          body: preview.png,
          contentType: 'image/png',
        });
        await (
          await this.db()
        ).run(
          `INSERT INTO variants (id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, checksum, width, height, status, created_at)
           VALUES (?, ?, 'page-1', 'pdf-preview', 1, ?, 'image/png', ?, ?, ?, ?, 'ready', ?)`,
          [
            previewId,
            fileId,
            previewKey,
            preview.png.byteLength,
            sha256(preview.png),
            preview.width,
            preview.height,
            nowIso(),
          ],
        );
        previewBody = {
          available: true,
          variantId: previewId,
          width: preview.width,
          height: preview.height,
          mime: 'image/png',
        };
      }
      body = {
        text: pdf.text,
        pageCount: pdf.pageCount,
        preview: previewBody,
        ...(pdf.code ? { code: pdf.code } : {}),
      };
    } else if (
      row.detected_mime === 'text/csv' ||
      record.declaredMime === 'text/csv'
    ) {
      const table = normalizeCsv(
        bytes.toString('utf8'),
        input.schema?.columns ?? {},
        input.invalidRows ?? 'collect',
      );
      body = { ...table };
    } else if (
      row.detected_mime === 'application/zip' ||
      record.declaredMime.includes('spreadsheetml')
    ) {
      const table = await normalizeXlsx(
        bytes,
        input.schema?.columns ?? {},
        input.sheet,
      );
      body = { ...table };
    } else throw fail('UNSUPPORTED_MIME');
    const payload = Buffer.from(JSON.stringify(body));
    const id = createId('variant');
    const key = assetObjectKey(
      ctx.principal.tenantId,
      fileId,
      'normalized',
      'json',
    );
    await (
      await this.driver()
    ).putObject({
      key,
      body: payload,
      contentType: 'application/json',
    });
    await (
      await this.db()
    ).run(
      `INSERT INTO variants (id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, checksum, status, created_at)
       VALUES (?, ?, 'normalized', 'normalize', 1, ?, 'application/json', ?, ?, 'ready', ?)`,
      [id, fileId, key, payload.byteLength, sha256(payload), nowIso()],
    );
    return {
      fileId,
      schemaVersion: 1,
      output: { format: 'json', variantId: id },
      body,
    };
  }

  async cancelJob(jobId: string, ctx: RequestContext): Promise<ProcessingJob> {
    return this.traced(ctx, 'jobs.cancel', { 'filevora.job.id': jobId }, () =>
      this.stopJob(jobId, ctx),
    );
  }

  private async stopJob(
    jobId: string,
    ctx: RequestContext,
  ): Promise<ProcessingJob> {
    const job = await this.readJob(jobId, ctx);
    if (
      job.state === 'succeeded' ||
      job.state === 'failed' ||
      job.state === 'cancelled' ||
      job.state === 'lost'
    )
      return job;
    // The cancelled row (and the file state) is written before FFmpeg is
    // stopped, so the worker that sees FFmpeg exit finds the row cancelled
    // and never records the stop as a failure.
    const sql = await this.db();
    const { touchJobRow, FILE_STATE_JOB_TYPES } =
      await import('../jobs/store.js');
    await sql.transaction(async () => {
      // Describe and webhook jobs do not own the file's processing state.
      if (FILE_STATE_JOB_TYPES.has(job.type)) {
        // A cancelled `hls` job leaves the file's other versions (and any
        // previous package) in place: `partially_ready` when one is ready.
        const state =
          job.type === HLS_JOB_TYPE
            ? await stateAfterHlsStop(sql, job.fileId)
            : 'failed';
        await sql.run(
          `UPDATE files SET processing_state = ?, updated_at = ? WHERE id = ?`,
          [state, nowIso(), job.fileId],
        );
      }
      await touchJobRow(sql, jobId, { state: 'cancelled' });
    });
    await stopRunner(jobId).catch(() => undefined);
    // A running job is locked by its worker and cannot be removed (BullMQ
    // throws); it was stopped through its runner and sees the cancelled row.
    await removeProcessingJob({
      env: this.config.env,
      redisUrl: this.config.queue.redisUrl,
      id: jobId,
      scope: queueScope(this.config),
    }).catch((error: unknown) => {
      if (!(error instanceof Error && /\blocked\b/i.test(error.message))) {
        throw error;
      }
    });
    return this.readJob(jobId, ctx);
  }

  /** List durable job rows for the caller's tenant (never includes payloads). */
  async listJobs(
    ctx: RequestContext,
    filter: {
      state?:
        | import('../types/index.js').JobRecordState
        | import('../types/index.js').JobRecordState[];
      type?: string;
      fileId?: string;
      since?: string;
      limit?: number;
      cursor?: string;
    } = {},
  ): Promise<{
    items: import('../types/index.js').JobSummary[];
    nextCursor: string | null;
  }> {
    return this.traced(ctx, 'jobs.read', {}, async () => {
      const sql = await this.db();
      const { listJobRows } = await import('../jobs/store.js');
      // The tenant last: a stray `tenantId` in an untyped filter never wins.
      const page = await listJobRows(sql, {
        ...filter,
        tenantId: ctx.principal.tenantId,
      });
      this.tel.setAttributes({ 'filevora.count': page.items.length });
      return page;
    });
  }

  /**
   * Enqueue a new job that retries a failed/cancelled/lost one (`retry_of`).
   * Does not reopen the old job.
   */
  async retryJob(
    jobId: string,
    ctx: RequestContext,
  ): Promise<import('../types/index.js').JobSummary> {
    return this.traced(ctx, 'jobs.retry', {}, () =>
      this.retryFailedJob(jobId, ctx),
    );
  }

  private async retryFailedJob(
    jobId: string,
    ctx: RequestContext,
  ): Promise<import('../types/index.js').JobSummary> {
    const sql = await this.db();
    const { assertJobRetryable, planRetryJob } =
      await import('../jobs/actions.js');
    const { projectJobRow, getJobRow } = await import('../jobs/store.js');
    const { recordSystemEvent } = await import('../webhooks/notify.js');
    const row = await assertJobRetryable(sql, jobId, ctx.principal.tenantId);
    const plan = planRetryJob(row, ctx.principal.id);
    // The new job's id (the retried one is `retry_of` on the job row).
    this.tel.setAttributes({
      'filevora.job.id': plan.newId,
      'filevora.file.id': plan.fileId,
    });
    await this.dispatchJob({
      id: plan.newId,
      fileId: plan.fileId,
      tenantId: plan.tenantId,
      type: plan.type,
      payload: plan.payload,
      maxAttempts: plan.maxAttempts,
      requestedBy: plan.requestedBy,
      retryOf: plan.retryOf,
    });
    await recordSystemEvent(sql, this.config, {
      tenantId: plan.tenantId,
      fileId: plan.fileId,
      type: 'job.retried',
      payload: { jobId: plan.newId, retryOf: plan.retryOf, jobType: plan.type },
      actor: ctx.principal.id,
      webhook: true,
    }).catch(() => undefined);
    const created = await getJobRow(sql, plan.newId, plan.tenantId);
    if (created) return projectJobRow(created);
    return {
      id: plan.newId,
      fileId: plan.fileId,
      tenantId: plan.tenantId,
      type: plan.type,
      state: 'queued',
      attempts: 0,
      maxAttempts: plan.maxAttempts,
      errorCode: null,
      errorMessage: null,
      retryOf: plan.retryOf,
      requestedBy: plan.requestedBy,
      queuedAt: nowIso(),
      startedAt: null,
      finishedAt: null,
      updatedAt: nowIso(),
      schemaVersion: 1,
      result: null,
    };
  }

  /** Bulk retry matching failed/cancelled/lost jobs (tenant-scoped). */
  async retryJobs(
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
    opts: { dryRun?: boolean; limit?: number } = {},
  ): Promise<import('../types/index.js').RetryReport> {
    return this.traced(ctx, 'jobs.retry.bulk', {}, () =>
      this.retryMatchingJobs(filter, ctx, opts),
    );
  }

  private async retryMatchingJobs(
    filter: Parameters<FileService['retryJobs']>[0],
    ctx: RequestContext,
    opts: { dryRun?: boolean; limit?: number },
  ): Promise<import('../types/index.js').RetryReport> {
    const sql = await this.db();
    const { planBulkRetry } = await import('../jobs/actions.js');
    const { recordSystemEvent } = await import('../webhooks/notify.js');
    const { report, plans } = await planBulkRetry(
      sql,
      { tenantId: ctx.principal.tenantId, ...filter },
      {
        dryRun: opts.dryRun,
        limit: opts.limit,
        requestedBy: ctx.principal.id,
      },
    );
    // Jobs retried (0 in a dry run).
    this.tel.setAttributes({ 'filevora.count': plans.length });
    for (const plan of plans) {
      await this.dispatchJob({
        id: plan.newId,
        fileId: plan.fileId,
        tenantId: plan.tenantId,
        type: plan.type,
        payload: plan.payload,
        maxAttempts: plan.maxAttempts,
        requestedBy: plan.requestedBy,
        retryOf: plan.retryOf,
      });
      await recordSystemEvent(sql, this.config, {
        tenantId: plan.tenantId,
        fileId: plan.fileId,
        type: 'job.retried',
        payload: {
          jobId: plan.newId,
          retryOf: plan.retryOf,
          jobType: plan.type,
        },
        actor: ctx.principal.id,
        webhook: true,
      }).catch(() => undefined);
    }
    return report;
  }

  /**
   * Re-run processing for a file in failed / partially_ready / ready state.
   * Returns an already-active job when one exists for the same kind.
   */
  async reprocessFile(
    fileId: string,
    options: {
      preset?: string;
      onlyFailed?: boolean;
      describe?: boolean;
      placeholdersOnly?: boolean;
      /** Encode configured `-smart` rows and leave counterparts alone. */
      smartCropOnly?: boolean;
    } = {},
    ctx: RequestContext,
  ): Promise<import('../types/index.js').JobSummary> {
    return this.traced(
      ctx,
      'files.reprocess',
      { 'filevora.file.id': fileId },
      async () => {
        const job = await this.requeueFile(fileId, options, ctx);
        this.tel.setAttributes({ 'filevora.job.id': job.id });
        return job;
      },
    );
  }

  private async requeueFile(
    fileId: string,
    options: NonNullable<Parameters<FileService['reprocessFile']>[1]>,
    ctx: RequestContext,
  ): Promise<import('../types/index.js').JobSummary> {
    const record = await this.readFile(fileId, ctx);
    const state = record.processingState;
    if (
      state !== 'failed' &&
      state !== 'partially_ready' &&
      state !== 'ready'
    ) {
      throw fail('JOB_NOT_RETRYABLE', {
        message: `Cannot reprocess a file in state ${state}.`,
      });
    }
    const sql = await this.db();
    const { findActiveJobForFile } = await import('../jobs/actions.js');
    const { projectJobRow, getJobRow } = await import('../jobs/store.js');
    const active = await findActiveJobForFile(
      sql,
      ctx.principal.tenantId,
      fileId,
      ['preset', 'recipe', HLS_JOB_TYPE],
    );
    if (active) return active;

    if (options.smartCropOnly === true && options.placeholdersOnly === true) {
      throw fail('INVALID_CONFIG', {
        message: 'smartCropOnly cannot be combined with placeholdersOnly.',
      });
    }
    if (options.smartCropOnly === true) {
      const onlyFailed = options.onlyFailed !== false;
      const jobId = createId('job');
      await this.dispatchMarkedQueued({
        id: jobId,
        fileId,
        tenantId: ctx.principal.tenantId,
        type: 'preset',
        payload: {
          schemaVersion: 1,
          onlyFailed,
          smartCropOnly: true,
        },
        maxAttempts: this.config.queue.maxAttempts,
        requestedBy: ctx.principal.id,
      });
      const row = await getJobRow(sql, jobId, ctx.principal.tenantId);
      if (row) return projectJobRow(row);
      return {
        id: jobId,
        fileId,
        tenantId: ctx.principal.tenantId,
        type: 'preset',
        state: this.config.processing.mode === 'sync' ? 'succeeded' : 'queued',
        attempts: 0,
        maxAttempts: this.config.queue.maxAttempts,
        errorCode: null,
        errorMessage: null,
        retryOf: null,
        requestedBy: ctx.principal.id,
        queuedAt: nowIso(),
        startedAt: null,
        finishedAt: this.config.processing.mode === 'sync' ? nowIso() : null,
        updatedAt: nowIso(),
        schemaVersion: 1,
        result: null,
      };
    }

    if (options.placeholdersOnly === true) {
      if (options.preset) {
        throw fail('INVALID_CONFIG', {
          message: 'placeholdersOnly cannot be combined with preset.',
        });
      }
      const jobId = createId('job');
      await this.dispatchMarkedQueued({
        id: jobId,
        fileId,
        tenantId: ctx.principal.tenantId,
        type: 'preset',
        payload: {
          schemaVersion: 1,
          onlyFailed: true,
          placeholdersOnly: true,
        },
        maxAttempts: this.config.queue.maxAttempts,
        requestedBy: ctx.principal.id,
      });
      const row = await getJobRow(sql, jobId, ctx.principal.tenantId);
      if (row) return projectJobRow(row);
      return {
        id: jobId,
        fileId,
        tenantId: ctx.principal.tenantId,
        type: 'preset',
        state: this.config.processing.mode === 'sync' ? 'succeeded' : 'queued',
        attempts: 0,
        maxAttempts: this.config.queue.maxAttempts,
        errorCode: null,
        errorMessage: null,
        retryOf: null,
        requestedBy: ctx.principal.id,
        queuedAt: nowIso(),
        startedAt: null,
        finishedAt: this.config.processing.mode === 'sync' ? nowIso() : null,
        updatedAt: nowIso(),
        schemaVersion: 1,
        result: null,
      };
    }

    const onlyFailed = options.onlyFailed !== false;
    // HLS-only presets (`video-hls`, a custom lone `video.hls`, or the `hls`
    // preset a `video.hls` transform left) run as an `hls` job. HLS is added
    // next to the file's versions, so an explicit HLS preset does not replace
    // the file's preset: a later plain reprocess still runs the main preset.
    const hlsPreset = findHlsOnlyPreset(
      options.preset || record.preset || this.config.defaults.preset,
      this.config.presets,
    );
    if (options.preset && !hlsPreset) {
      await sql.run(
        `UPDATE files SET preset = ?, updated_at = ? WHERE id = ?`,
        [options.preset, nowIso(), fileId],
      );
    }
    const jobId = createId('job');
    const jobType = hlsPreset ? HLS_JOB_TYPE : 'preset';
    await this.dispatchMarkedQueued({
      id: jobId,
      fileId,
      tenantId: ctx.principal.tenantId,
      type: jobType,
      payload: hlsPreset
        ? hlsJobPayload({
            preset: hlsPreset.name,
            hls: await this.hlsOptionsFor(hlsPreset, fileId, ctx),
            onlyFailed,
          })
        : {
            schemaVersion: 1,
            onlyFailed,
            ...(options.preset ? { preset: options.preset } : {}),
          },
      maxAttempts: this.config.queue.maxAttempts,
      requestedBy: ctx.principal.id,
    });
    if (options.describe) {
      const storage = await this.driver();
      await enqueueAssetDescription(sql, storage, this.config, fileId, {
        retrigger: true,
        requestedBy: ctx.principal.id,
      }).catch(() => undefined);
    }
    const row = await getJobRow(sql, jobId, ctx.principal.tenantId);
    if (row) return projectJobRow(row);
    return {
      id: jobId,
      fileId,
      tenantId: ctx.principal.tenantId,
      type: jobType,
      state: this.config.processing.mode === 'sync' ? 'succeeded' : 'queued',
      attempts: 0,
      maxAttempts: this.config.queue.maxAttempts,
      errorCode: null,
      errorMessage: null,
      retryOf: null,
      requestedBy: ctx.principal.id,
      queuedAt: nowIso(),
      startedAt: null,
      finishedAt: this.config.processing.mode === 'sync' ? nowIso() : null,
      updatedAt: nowIso(),
      schemaVersion: 1,
      result: null,
    };
  }

  /**
   * Re-send logged events to a webhook URL with fresh signed URLs.
   * Opt-in operator recovery; respects webhook URL safety rules.
   */
  async replayEvents(
    ctx: RequestContext,
    input: {
      to: string;
      after: string;
      secret?: string;
      types?: string[];
      limit?: number;
    },
  ): Promise<{ replayed: number; nextCursor: string | null }> {
    return this.traced(ctx, 'events.read', {}, async () => {
      const result = await this.replayToWebhook(ctx, input);
      this.tel.setAttributes({ 'filevora.count': result.replayed });
      return result;
    });
  }

  private async replayToWebhook(
    ctx: RequestContext,
    input: Parameters<FileService['replayEvents']>[1],
  ): Promise<{ replayed: number; nextCursor: string | null }> {
    const { assertWebhookUrl } = await import('../webhooks/target.js');
    const { enqueueWebhookJob } = await import('../webhooks/deliver.js');
    const { webhookProgress, buildWebhookBody } =
      await import('../webhooks/payload.js');
    await assertWebhookUrl(input.to, this.config);
    const secret = input.secret || this.config.webhooks.secret;
    if (!secret) {
      throw fail('WEBHOOK_REJECTED', {
        message: 'A webhook secret is required to replay events.',
      });
    }
    const sql = await this.db();
    const page = await this.queryEvents(ctx, {
      after: input.after,
      ...(input.types ? { types: input.types } : {}),
      limit: input.limit ?? 50,
    });
    let replayed = 0;
    for (const event of page.events) {
      if (!event.fileId) continue;
      if (!(WEBHOOK_EVENT_NAMES as readonly string[]).includes(event.type))
        continue;
      const progress = await webhookProgress(sql, this.config, event.fileId);
      const body = buildWebhookBody(
        progress,
        event.type as WebhookEventName,
        {},
        event.id,
      );
      await enqueueWebhookJob({
        config: this.config,
        fileId: event.fileId,
        tenantId: ctx.principal.tenantId,
        event: event.type as WebhookEventName,
        url: input.to,
        secret,
        body: JSON.stringify(body),
        sql,
        eventId: event.id,
      });
      replayed += 1;
    }
    if (this.config.processing.mode !== 'sync') this.ensureWorker();
    return { replayed, nextCursor: page.nextCursor };
  }

  /**
   * Poll the durable event log with a settle-window cursor (ADR 0035).
   *
   * Telemetry (D13): the `filevora.events.read` span covers the first query
   * only and ends before a long poll starts waiting; a re-query that returns
   * events gets its own short sibling span. Waiting never has a span.
   */
  async listEvents(
    ctx: RequestContext,
    filter: {
      after?: string;
      types?: string[];
      fileId?: string;
      limit?: number;
      waitMs?: number;
      /** Aborts a pending long poll (SSE disconnect, watchEvents stop). */
      signal?: AbortSignal;
    } = {},
  ): Promise<import('../types/index.js').EventPage> {
    const maxWait = this.eventWaitMs(filter.waitMs);
    const page = await this.traced(
      ctx,
      'events.read',
      {
        'filevora.events.long_poll': maxWait > 0,
        'filevora.events.wait_ms': maxWait,
      },
      async () => {
        const first = await this.queryEvents(ctx, filter);
        this.tel.setAttributes({
          'filevora.events.count': first.events.length,
        });
        return first;
      },
    );
    if (page.events.length > 0 || maxWait <= 0) return page;
    return this.waitForEvents(ctx, filter, maxWait, page);
  }

  /** The long-poll wait, capped by `events.maxWaitSeconds`. */
  private eventWaitMs(waitMs: number | undefined): number {
    return Math.min(
      Math.max(waitMs ?? 0, 0),
      this.config.events.maxWaitSeconds * 1000,
    );
  }

  /**
   * The first poll of `watchEvents` with telemetry on: `listEvents` with the
   * first query as the `filevora.events.stream` span (it validates the cursor,
   * so a failure shows on that span) and the wait untraced, like the SSE route.
   */
  private async firstWatchPage(
    ctx: RequestContext,
    filter: EventListFilter,
  ): Promise<import('../types/index.js').EventPage> {
    const tel = this.tel;
    const maxWait = this.eventWaitMs(filter.waitMs);
    const page = await tel.span(
      'filevora.events.stream',
      { 'filevora.operation': 'events.read' },
      () => tel.suppressed(() => this.queryEvents(ctx, filter)),
    );
    if (page.events.length > 0 || maxWait <= 0) return page;
    return tel.suppressed(() => this.waitForEvents(ctx, filter, maxWait, page));
  }

  /** One event-log query. No telemetry of its own. */
  private async queryEvents(
    ctx: RequestContext,
    filter: EventListFilter,
  ): Promise<import('../types/index.js').EventPage> {
    const sql = await this.db();
    const { listEventRows, EVENT_SETTLE_WINDOW_MS } =
      await import('../events/outbox.js');
    return listEventRows(sql, {
      tenantId: ctx.principal.tenantId,
      retentionDays: this.config.events.retentionDays,
      settleWindowMs: this.eventSettleWindowMs(EVENT_SETTLE_WINDOW_MS),
      ...(filter.after ? { after: filter.after } : {}),
      ...(filter.types ? { types: filter.types } : {}),
      ...(filter.fileId ? { fileId: filter.fileId } : {}),
      ...(filter.limit !== undefined ? { limit: filter.limit } : {}),
    });
  }

  /** Production uses the ADR settle window; tests skip it for speed. */
  private eventSettleWindowMs(windowMs: number): number {
    return this.config.env === 'test' ? 0 : windowMs;
  }

  /** The long-poll wait after an empty first query. Runs outside any span. */
  private async waitForEvents(
    ctx: RequestContext,
    filter: EventListFilter,
    maxWait: number,
    empty: import('../types/index.js').EventPage,
  ): Promise<import('../types/index.js').EventPage> {
    const { waitForEventWake, EVENT_SETTLE_WINDOW_MS } =
      await import('../events/outbox.js');
    const settleWindowMs = this.eventSettleWindowMs(EVENT_SETTLE_WINDOW_MS);
    let page = empty;
    const deadline = Date.now() + maxWait;
    // Long poll: Redis pub/sub is only a wake-up hint, the database is the
    // source of truth. A wake can arrive before the writer commits, for an
    // event another filter excludes, or inside the settle window, so loop
    // until a visible event exists or the wait ends.
    while (!filter.signal?.aborted) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      let woke = false;
      if (this.config.queue.redisUrl) {
        woke = await waitForEventWake({
          redisUrl: this.config.queue.redisUrl,
          tenantId: ctx.principal.tenantId,
          waitMs: Math.min(remaining, 1_000),
          ...(filter.signal ? { signal: filter.signal } : {}),
        });
      } else {
        await pause(Math.min(remaining, 1_000), filter.signal);
      }
      if (filter.signal?.aborted) break;
      if (woke && settleWindowMs > 0) {
        await pause(
          Math.min(settleWindowMs, Math.max(deadline - Date.now(), 0)),
          filter.signal,
        );
      }
      page = await this.requeryEvents(ctx, filter);
      if (page.events.length > 0) return page;
    }
    return page;
  }

  /**
   * A long-poll re-query. Empty results (one per wake or second of waiting)
   * record nothing; a result with events, or a failure, is recorded as a
   * short `filevora.events.read` span covering the query (D13).
   */
  private async requeryEvents(
    ctx: RequestContext,
    filter: EventListFilter,
  ): Promise<import('../types/index.js').EventPage> {
    const tel = this.tel;
    if (!tel.active) return this.queryEvents(ctx, filter);
    const startTime = Date.now();
    const attrs = (count?: number) => ({
      'filevora.operation': 'events.read',
      'filevora.events.long_poll': true,
      'filevora.events.count': count,
      'filevora.tenant.id': ctx.principal.tenantId,
    });
    let page: import('../types/index.js').EventPage;
    try {
      page = await tel.suppressed(() => this.queryEvents(ctx, filter));
    } catch (error) {
      return tel.span(
        'filevora.events.read',
        attrs(),
        () => {
          throw error;
        },
        { startTime },
      );
    }
    if (page.events.length > 0) {
      await tel.span(
        'filevora.events.read',
        attrs(page.events.length),
        () => undefined,
        { startTime },
      );
    }
    return page;
  }

  /**
   * Async iterator over the event log. Keeps its own cursor and reconnects
   * by re-polling after gaps (at-least-once; dedupe by event id).
   */
  async *watchEvents(
    ctx: RequestContext,
    opts: {
      after?: string;
      types?: string[];
      fileId?: string;
      intervalMs?: number;
      signal?: AbortSignal;
    } = {},
  ): AsyncGenerator<
    import('../types/index.js').FilevoraEvent,
    void,
    undefined
  > {
    let cursor = opts.after;
    const intervalMs = opts.intervalMs ?? 500;
    const seen = new Set<string>();
    const tel = this.tel;
    // Telemetry (D13): the first poll's query is one `filevora.events.stream`
    // span; every later poll (and every wait) runs with Filevora spans
    // suppressed, so a long-lived watcher never emits a span per poll.
    let first = true;
    while (!opts.signal?.aborted) {
      const filter: EventListFilter = {
        ...(cursor ? { after: cursor } : {}),
        ...(opts.types ? { types: opts.types } : {}),
        ...(opts.fileId ? { fileId: opts.fileId } : {}),
        waitMs: intervalMs,
        limit: 100,
        ...(opts.signal ? { signal: opts.signal } : {}),
      };
      const page = !tel.active
        ? await this.listEvents(ctx, filter)
        : first
          ? await this.firstWatchPage(ctx, filter)
          : await tel.suppressed(() => this.listEvents(ctx, filter));
      first = false;
      for (const event of page.events) {
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        yield event;
      }
      if (page.nextCursor) cursor = page.nextCursor;
      else if (page.events.length > 0) {
        const last = page.events[page.events.length - 1]!;
        cursor = eventCursorOf(last);
      }
      if (opts.signal?.aborted) return;
      if (page.events.length === 0) {
        await pause(intervalMs, opts.signal);
      }
    }
  }

  /**
   * Stop pending/running work for a just-trashed file. Uses cancelJob (and thus
   * stopRunner) for encode/transform jobs so active FFmpeg children are
   * signalled like an explicit host cancel. Describe jobs are removed without
   * cancelJob so a ready file is not marked failed. Marks interrupted work for
   * restore re-queue.
   */
  private async cancelJobsForTrashedFile(
    row: FileRow,
    ctx: RequestContext,
  ): Promise<void> {
    const processingInterrupted =
      row.processing_state === 'queued' ||
      row.processing_state === 'processing' ||
      row.processing_state === 'retrying' ||
      row.processing_state === 'partially_ready';
    const describeInterrupted =
      Number(row.describe_requested) === 1 &&
      row.description_status === 'pending';
    const meta = safeMeta(row.metadata_json);
    // `hls` jobs from a reprocess or a transform have their own ids: find
    // them in the job table so trash stops their FFmpeg too.
    const hlsJobIds = (
      await (
        await this.db()
      )
        .all<{ id: string }>(
          `SELECT id FROM filevora_jobs
           WHERE tenant_id = ? AND file_id = ? AND type = ? AND state IN ('queued', 'running')`,
          [row.tenant_id, row.id, HLS_JOB_TYPE],
        )
        .catch(() => [])
    ).map((job) => job.id);
    const encodeJobIds = [
      ...new Set(
        [
          `preset_${row.id}`,
          `inline_${row.id}`,
          meta.filevoraJobId,
          ...hlsJobIds,
        ].filter((id): id is string => Boolean(id)),
      ),
    ];
    const describeJobIds = [
      `describe_${row.id}`,
      `describe_ready_${row.id}`,
      `describe_manual_${row.id}`,
    ];
    // Classify from the live queue job — filevoraTransform stays in metadata after
    // a finished transform and must not block later preset re-queue on restore.
    let transformJobLive = false;
    if (processingInterrupted && meta.filevoraJobId) {
      const live = await readProcessingJob({
        env: this.config.env,
        redisUrl: this.config.queue.redisUrl,
        id: meta.filevoraJobId,
        scope: queueScope(this.config),
      }).catch(() => undefined);
      if (
        live &&
        live.data.fileId === row.id &&
        live.data.type === 'transform'
      ) {
        transformJobLive = true;
      }
    }
    for (const jobId of encodeJobIds) {
      try {
        await this.stopJob(jobId, ctx);
      } catch {
        await stopRunner(jobId).catch(() => undefined);
        await removeProcessingJob({
          env: this.config.env,
          redisUrl: this.config.queue.redisUrl,
          id: jobId,
          scope: queueScope(this.config),
        }).catch(() => undefined);
      }
    }
    for (const jobId of describeJobIds) {
      await stopRunner(jobId).catch(() => undefined);
      await removeProcessingJob({
        env: this.config.env,
        redisUrl: this.config.queue.redisUrl,
        id: jobId,
        scope: queueScope(this.config),
      }).catch(() => undefined);
    }
    if (!processingInterrupted && !describeInterrupted) return;
    // cancelJob may have set processing_state to failed; restore needs a clear
    // re-queue signal. Transform payloads lived on the cancelled job — leave
    // those queued for host re-trigger; presets re-queue automatically on restore.
    // 'describe' means only description was interrupted (do not re-run presets).
    const nextMeta = {
      ...meta,
      filevoraTrashInterrupted: processingInterrupted
        ? transformJobLive
          ? 'transform'
          : '1'
        : 'describe',
    };
    await (
      await this.db()
    ).run(
      `UPDATE files SET processing_state = ?, metadata_json = ?, updated_at = ? WHERE id = ?`,
      [
        processingInterrupted ? 'queued' : row.processing_state,
        JSON.stringify(nextMeta),
        nowIso(),
        row.id,
      ],
    );
  }

  /**
   * Restore after trash stopped an `hls` job (upload, reprocess, or
   * transform): queue it again with the options it had, under a new id.
   * False when the file's newest processing job was not `hls`.
   */
  private async resumeHlsAfterRestore(
    row: FileRow,
    ctx: RequestContext,
  ): Promise<boolean> {
    const sql = await this.db();
    const { FILE_STATE_JOB_TYPES } = await import('../jobs/store.js');
    const types = [...FILE_STATE_JOB_TYPES];
    const last = await sql.get<{ type: string; descriptor_json: string }>(
      `SELECT type, descriptor_json FROM filevora_jobs
       WHERE tenant_id = ? AND file_id = ? AND type IN (${types.map(() => '?').join(', ')})
       ORDER BY queued_at DESC, id DESC
       LIMIT 1`,
      [row.tenant_id, row.id, ...types],
    );
    if (!last || last.type !== HLS_JOB_TYPE) return false;
    let payload: Record<string, unknown>;
    try {
      const descriptor = JSON.parse(last.descriptor_json) as Record<
        string,
        unknown
      >;
      const { recipeId, options } = hlsJobOptions(
        descriptor,
        row.preset,
        this.config.presets,
      );
      payload = hlsJobPayload({
        preset: recipeId,
        hls: options,
        // The interrupted job's own choice (a transform forces a new package).
        onlyFailed: descriptor.onlyFailed !== false,
      });
    } catch {
      return false;
    }
    await this.dispatchMarkedQueued({
      id:
        this.config.processing.mode === 'sync'
          ? `inline_${row.id}`
          : createId('job'),
      fileId: row.id,
      tenantId: ctx.principal.tenantId,
      type: HLS_JOB_TYPE,
      payload,
      maxAttempts: this.config.queue.maxAttempts,
      requestedBy: ctx.principal.id,
    });
    return true;
  }

  /**
   * After restore: clear the trash-interrupt flag and re-queue preset/describe
   * work when trash stopped an in-flight job. Transform interrupts stay queued
   * for the host to re-trigger (job payload was cancelled with the queue job).
   */
  private async resumeProcessingAfterRestore(
    fileId: string,
    ctx: RequestContext,
  ): Promise<void> {
    const sql = await this.db();
    const row = await sql.get<FileRow>(
      `SELECT * FROM files WHERE id = ? AND tenant_id = ? AND ${LIVE_FILE_PREDICATE}`,
      [fileId, ctx.principal.tenantId],
    );
    if (!row) return;
    const meta = safeMeta(row.metadata_json);
    const interrupted = meta.filevoraTrashInterrupted;
    if (!interrupted) return;
    if (interrupted === '1') {
      const needsProcessing =
        row.processing_state === 'queued' ||
        row.processing_state === 'processing' ||
        row.processing_state === 'retrying' ||
        row.processing_state === 'partially_ready' ||
        row.processing_state === 'failed';
      if (needsProcessing && (await this.resumeHlsAfterRestore(row, ctx))) {
        // The interrupted work was an `hls` job: it runs again as one.
      } else if (needsProcessing) {
        const mime = row.detected_mime || row.declared_mime || '';
        const queued = await this.enqueuePreset(fileId, mime, ctx);
        if (!queued) {
          await sql.run(
            `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ? AND processing_state IN ('queued', 'failed')`,
            [nowIso(), fileId],
          );
        }
      }
    }
    // Transform interrupts stay queued for the host to re-trigger; describe still resumes.
    // 'describe' skips preset re-queue (processing was not interrupted by trash).
    if (
      Number(row.describe_requested) === 1 &&
      row.description_status === 'pending'
    ) {
      await this.finishDescribe(fileId, {
        retrigger: true,
        requestedBy: ctx.principal.id,
      });
    }
    // Clear after successful re-queue attempts so a failed enqueuePreset keeps the
    // flag for a later restore retry. finishDescribe never throws.
    const latest = await sql.get<FileRow>('SELECT * FROM files WHERE id = ?', [
      fileId,
    ]);
    if (latest) {
      const nextMeta = safeMeta(latest.metadata_json);
      if (nextMeta.filevoraTrashInterrupted) {
        delete nextMeta.filevoraTrashInterrupted;
        await sql.run(
          `UPDATE files SET metadata_json = ?, updated_at = ? WHERE id = ?`,
          [JSON.stringify(nextMeta), nowIso(), fileId],
        );
      }
    }
  }

  async processingSnapshot(
    fileId: string,
    ctx: RequestContext,
    opts?: { baseUrl?: string },
  ): Promise<ProgressEvent> {
    return this.traced(ctx, 'job.read', { 'filevora.file.id': fileId }, () =>
      this.snapshotProgress(fileId, ctx, opts),
    );
  }

  private async snapshotProgress(
    fileId: string,
    ctx: RequestContext,
    opts?: { baseUrl?: string },
  ): Promise<ProgressEvent> {
    const record = await this.readFile(fileId, ctx);
    const jobId = record.metadata.filevoraJobId ?? null;
    const errorCode =
      record.metadata.filevoraImportError ??
      record.metadata.filevoraSafetyError;
    const base = {
      schemaVersion: 1 as const,
      fileId: record.id,
      parentId: record.parentId ?? null,
      jobId,
    };
    const description = descriptionProgress({
      status: record.description?.status,
      processingState: record.processingState,
    });
    const withDescription = description ? { description } : {};
    if (
      record.metadata.filevoraSource === 'remote-url' &&
      record.uploadState !== 'verified'
    ) {
      const progress =
        this.remoteProgress.get(fileId) ??
        (await sharedDownloadProgress(fileId));
      const failed = record.processingState === 'failed';
      const total = progress?.total ?? null;
      const received = progress?.received ?? 0;
      return {
        ...base,
        state: failed ? 'failed' : 'downloading',
        phase: 'download',
        percentage:
          total && total > 0
            ? Math.min(100, Math.round((received / total) * 100))
            : null,
        etaMs: null,
        quiet: false,
        terminal: failed,
        ...(errorCode ? { errorCode } : {}),
        ...withDescription,
      };
    }
    if (
      record.uploadState === 'uploading' ||
      record.uploadState === 'authorized'
    ) {
      return {
        ...base,
        phase: 'upload',
        state: record.uploadState,
        percentage: await this.uploadPercent(record.id),
        etaMs: null,
        quiet: false,
        terminal: false,
        ...withDescription,
      };
    }
    const progress = await readProcessingProgress(fileId);
    const quiet = !streamsDetailedProgress(record.detectedMime);
    const failed = record.processingState === 'failed';
    const terminal =
      record.processingState === 'none' ||
      record.processingState === 'ready' ||
      record.processingState === 'partially_ready' ||
      failed ||
      record.processingState === 'quarantined' ||
      record.processingState === 'deleted';
    const versions =
      terminal && record.uploadState === 'verified' && !failed && opts?.baseUrl
        ? await this.progressVersions(record.id, opts.baseUrl, ctx)
        : undefined;
    const placeholder =
      record.uploadState === 'verified'
        ? await resolveSnapshotPlaceholder(await this.db(), record.id)
        : undefined;
    return {
      ...base,
      phase: 'processing',
      state: record.processingState,
      percentage:
        progress.ratio == null ? null : Math.round(progress.ratio * 100),
      etaMs: quiet ? null : progress.etaMs,
      quiet,
      terminal,
      ...(errorCode ? { errorCode } : {}),
      ...(versions ? { versions } : {}),
      ...(placeholder !== undefined ? { placeholder } : {}),
      ...withDescription,
    };
  }

  /**
   * Yield each changed progress snapshot until the terminal one. Quiet
   * (image and document) jobs yield only the terminal event. This is the
   * stream `GET /files/:fileId/progress` sends as SSE.
   */
  async *watchProgress(
    fileId: string,
    ctx: RequestContext,
    opts: WatchProgressOptions = {},
  ): AsyncGenerator<ProgressEvent, void, undefined> {
    const intervalMs = opts.intervalMs ?? 100;
    const descriptionWaitMs =
      opts.descriptionTimeoutMs ?? DESCRIPTION_STREAM_TIMEOUT_MS;
    let previous = '';
    let processingDoneAt: number | null = null;
    const tel = this.tel;
    const snapshotOpts = opts.baseUrl ? { baseUrl: opts.baseUrl } : {};
    // Telemetry (D13): the first snapshot is the `filevora.job.read` span
    // (what `GET /files/:fileId/progress` records); later polls are
    // suppressed, so a long watch never emits a span per poll.
    let first = true;
    while (!opts.signal?.aborted) {
      const snapshot = !tel.active
        ? await this.snapshotProgress(fileId, ctx, snapshotOpts)
        : first
          ? await this.processingSnapshot(fileId, ctx, snapshotOpts)
          : await tel.suppressed(() =>
              this.snapshotProgress(fileId, ctx, snapshotOpts),
            );
      first = false;
      const line = JSON.stringify(snapshot);
      const placeholderUpdate =
        snapshot.placeholder !== undefined && snapshot.placeholder !== null;
      if (
        line !== previous &&
        (!snapshot.quiet || snapshot.terminal || placeholderUpdate)
      ) {
        previous = line;
        yield snapshot;
      }
      if (snapshot.terminal) {
        // Assets that asked for a description keep the stream open until it is terminal.
        if (!snapshot.description || snapshot.description.terminal) return;
        processingDoneAt ??= Date.now();
        // A description that was never queued must not hold the stream open forever.
        if (Date.now() - processingDoneAt >= descriptionWaitMs) return;
      }
      await pause(intervalMs, opts.signal);
    }
  }

  async getJob(jobId: string, ctx: RequestContext): Promise<ProcessingJob> {
    // `GET /jobs/:jobId` is `jobs.read` in the route table.
    return this.traced(ctx, 'jobs.read', { 'filevora.job.id': jobId }, () =>
      this.readJob(jobId, ctx),
    );
  }

  private async readJob(
    jobId: string,
    ctx: RequestContext,
  ): Promise<ProcessingJob> {
    const sql = await this.db();
    const { getJobRow, projectJobRow } = await import('../jobs/store.js');
    const row = await getJobRow(sql, jobId, ctx.principal.tenantId);
    if (row) {
      const summary = projectJobRow(row);
      const apiState =
        summary.state === 'running' ? 'processing' : summary.state;
      return {
        id: summary.id,
        fileId: summary.fileId,
        tenantId: summary.tenantId,
        type: summary.type,
        state: apiState,
        attempts: summary.attempts,
        maxAttempts: summary.maxAttempts,
        schemaVersion: summary.schemaVersion ?? 1,
        errorCode: summary.errorCode,
        errorMessage: summary.errorMessage,
        result: null,
        createdAt: summary.queuedAt,
        updatedAt: summary.updatedAt,
        runAfter: summary.queuedAt,
        retryOf: summary.retryOf,
        requestedBy: summary.requestedBy,
        queuedAt: summary.queuedAt,
        startedAt: summary.startedAt,
        finishedAt: summary.finishedAt,
      };
    }
    const job = await readProcessingJob({
      env: this.config.env,
      redisUrl: this.config.queue.redisUrl,
      id: jobId,
      scope: queueScope(this.config),
    });
    if (!job || job.data.tenantId !== ctx.principal.tenantId)
      throw fail('NOT_FOUND');
    const state = await job.getState();
    const mapped =
      state === 'active'
        ? 'processing'
        : state === 'completed'
          ? 'succeeded'
          : state === 'failed'
            ? 'failed'
            : state === 'cancelled'
              ? 'cancelled'
              : 'queued';
    const now = new Date(job.timestamp).toISOString();
    return {
      id: job.id ?? jobId,
      fileId: job.data.fileId,
      tenantId: job.data.tenantId,
      type: job.data.type,
      state: mapped,
      attempts:
        job.attemptsMade + job.stalledCounter + (state === 'active' ? 1 : 0),
      maxAttempts: job.opts.attempts ?? this.config.queue.maxAttempts,
      schemaVersion: job.data.schemaVersion,
      errorCode:
        state === 'failed' ? readJobFailure(job.failedReason).code : null,
      errorMessage:
        state === 'failed' ? readJobFailure(job.failedReason).message : null,
      // Never return BullMQ returnvalue — webhook jobs embed secrets.
      result: null,
      createdAt: now,
      updatedAt: now,
      runAfter: now,
    };
  }

  ensureWorker(): number {
    const started = ensureEmbeddedWorker(this.config);
    if (started.child) this.worker = started.child;
    return started.pid;
  }

  /** The `filevora doctor` report for this instance's config. `GET /health` serves it. */
  async doctor(): Promise<DoctorReport> {
    const { runDoctor } = await import('../diagnostics/doctor.js');
    const options = filesOptionsFromResolved(this.config);
    // The worker options carry telemetry flags only; the doctor's provider
    // check needs this instance's explicit providers too.
    const { tracerProvider, meterProvider } = this.config.telemetry ?? {};
    if (options.telemetry && (tracerProvider || meterProvider)) {
      options.telemetry = {
        ...options.telemetry,
        ...(tracerProvider ? { tracerProvider } : {}),
        ...(meterProvider ? { meterProvider } : {}),
      };
    }
    return runDoctor(options);
  }

  /** Create the Filevora tables in the host database, like `filevora migrate`. Stored mode only. */
  async migrate(): Promise<{ ok: true; mode: 'stored' }> {
    const { migrateHost } = await import('../metadata/migrate-host.js');
    await migrateHost(this.config);
    // This instance's open connection now sees the 1.4.0 columns too.
    if (this.sql) {
      markVersionMetadataColumn(this.sql);
      markFocusJsonColumn(this.sql);
    }
    return { ok: true, mode: 'stored' };
  }

  /** Built-in presets plus the custom presets in this instance's config. */
  listPresets(): PresetSummary[] {
    return listPresets(this.config.presets);
  }

  async createUpload(
    input: CreateUploadInput,
    ctx: RequestContext,
  ): Promise<Upload> {
    return this.traced(
      ctx,
      'upload.create',
      () => ({
        'filevora.upload.mode': 'chunked',
        'filevora.file.kind': telemetryKind(input?.mimeType),
        'filevora.preset': this.knownPreset(input?.preset),
        'filevora.bytes': input?.bytes,
      }),
      () => this.openUploadSession(input, ctx),
    );
  }

  private async openUploadSession(
    input: CreateUploadInput,
    ctx: RequestContext,
  ): Promise<Upload> {
    assertUploadFields(input);
    const policy = ctx.policy ?? {};
    const maxFileBytes = this.maxFileBytesFor(ctx);
    const mimeType = input.mimeType.toLowerCase();
    if (
      !Number.isInteger(input.bytes) ||
      input.bytes < 1 ||
      input.bytes > maxFileBytes
    ) {
      throw fail('FILE_TOO_LARGE');
    }
    if (
      (policy.allowedMimeTypes &&
        !mimeAllowed(mimeType, policy.allowedMimeTypes)) ||
      !mimeAllowed(mimeType, this.config.defaults.allowedMimeTypes)
    )
      throw fail('UNSUPPORTED_MIME');
    const sql = await this.db();
    const filename = sanitizeFilename(input.filename);
    const ownerId = ctx.ownerId || policy.ownerId;
    if (input.checksum && !/^[a-f0-9]{64}$/i.test(input.checksum)) {
      throw fail('CHECKSUM_MISMATCH', {
        message: 'checksum must be a SHA-256 hex digest.',
      });
    }
    let metadata: Record<string, string>;
    try {
      metadata = {
        ...metadataObject(input.metadata),
        ...(await this.checkedWebhook(input.webhook)),
        ...(input.onDuplicate
          ? { filevoraOnDuplicate: input.onDuplicate }
          : {}),
      };
    } catch (error) {
      if (isFileSdkError(error)) throw error;
      throw fail('INVALID_CONFIG', {
        message: error instanceof Error ? error.message : 'Invalid metadata.',
      });
    }
    const preset = this.presetName(ctx, input.preset);
    const wanted = this.wantsDescribe(ctx, input.describe);
    const visibility = this.resolveVisibility(input.visibility);
    const reservedOwner = ownerId || ctx.principal.id;
    if (input.checksum) {
      const instant = await this.tryInstantDedupOnCreate({
        input,
        ctx,
        sql,
        filename,
        mimeType,
        preset,
        visibility,
        metadata,
        reservedOwner,
        wanted,
      });
      if (instant) return instant;
    }
    if (input.idempotencyKey) {
      const existing = await sql.get<SessionRow>(
        'SELECT * FROM upload_sessions WHERE tenant_id = ? AND idempotency_key = ?',
        [ctx.principal.tenantId, input.idempotencyKey],
      );
      if (existing) {
        if (
          existing.declared_bytes !== input.bytes ||
          existing.declared_mime !== mimeType ||
          existing.filename !== filename
        ) {
          throw fail('IDEMPOTENCY_CONFLICT');
        }
        // Replay returns the original row. A different parentId or display name is not written.
        this.tel.setAttributes({ 'filevora.file.id': existing.file_id });
        if (wanted) await this.markDescribe(existing.file_id);
        return await this.mapSession(existing);
      }
    }
    const now = nowIso();
    const fileId = createId('file');
    this.tel.setAttributes({ 'filevora.file.id': fileId });
    const displayName = storedDisplayName(input.filename, filename, fileId);
    const sessionId = createId('upl');
    const partSize = this.config.upload.chunkBytes;
    const partCount = Math.ceil(input.bytes / partSize);
    if (partCount > 10_000) throw fail('FILE_TOO_LARGE');
    const expiresAt = addSeconds(now, this.config.upload.ttlSeconds);
    await sql.transaction(async () => {
      const parentId = await this.parentForNewFile(sql, ctx, input.parentId);
      await this.assertQuota(ctx, input.bytes, {
        sql,
        ownerId: reservedOwner,
        mode: 'chunked',
      });
      await sql.run(
        `INSERT INTO files (
          id, tenant_id, owner_id, original_name, display_name, parent_id, declared_mime, detected_mime, bytes, checksum,
          original_object_key, visibility, upload_state, processing_state, preset, metadata_json,
          pinned, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?, 'authorized', 'none', ?, ?, 0, ?, ?, NULL)`,
        [
          fileId,
          ctx.principal.tenantId,
          reservedOwner,
          filename,
          displayName,
          parentId,
          mimeType,
          input.bytes,
          visibility,
          preset,
          JSON.stringify(metadata),
          now,
          now,
        ],
      );
      await sql.run('UPDATE files SET url_salt = ? WHERE id = ?', [
        this.freshSalt(),
        fileId,
      ]);
      await sql.run(
        `INSERT INTO upload_sessions (
          id, file_id, tenant_id, owner_id, status, transport, part_size, declared_bytes, part_count,
          expires_at, idempotency_key, declared_mime, filename, preset, metadata_json, checksum, created_at
        ) VALUES (?, ?, ?, ?, 'authorized', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          sessionId,
          fileId,
          ctx.principal.tenantId,
          ctx.principal.id,
          'chunked-http',
          partSize,
          input.bytes,
          partCount,
          expiresAt,
          input.idempotencyKey ?? null,
          mimeType,
          filename,
          preset,
          JSON.stringify(metadata),
          input.checksum?.toLowerCase() ?? null,
          now,
        ],
      );
      await this.audit(sql, ctx.principal, fileId, 'session.create', {
        sessionId,
      });
    });
    const created = await sql.get<SessionRow>(
      'SELECT * FROM upload_sessions WHERE id = ?',
      [sessionId],
    );
    if (!created)
      throw fail('STORAGE_UNAVAILABLE', {
        message: 'The upload session was not stored.',
      });
    if (wanted) await this.markDescribe(fileId);
    await this.bumpUsageCache(ctx.principal.tenantId);
    return await this.mapSession(created);
  }

  /**
   * Create an asset from a remote URL and return its id immediately.
   * The download and the normal encoding queue continue after this returns.
   */
  async createFromUrl(
    input: {
      url: string;
      webhook?: WebhookRequest;
      preset?: string;
      visibility?: Visibility;
      describe?: boolean;
      metadata?: Record<string, string>;
      attrs?: Record<string, string>;
      onDuplicate?: DedupMode;
      parentId?: string | null;
    },
    ctx: RequestContext,
  ): Promise<FileRecord> {
    return this.traced(
      ctx,
      'file.import',
      { 'filevora.upload.mode': 'url' },
      () => this.startRemoteImport(input, ctx),
    );
  }

  private async startRemoteImport(
    input: Parameters<FileService['createFromUrl']>[0],
    ctx: RequestContext,
  ): Promise<FileRecord> {
    if (typeof input.url !== 'string' || !input.url) {
      throw fail('INVALID_CONFIG', { message: 'url is required.' });
    }
    const preset = this.presetName(ctx, input.preset);
    const wanted = this.wantsDescribe(ctx, input.describe);
    const visibility = this.resolveVisibility(input.visibility);
    const fileId = createId('file');
    this.tel.setAttributes({ 'filevora.file.id': fileId });
    const segment = remotePathSegment(input.url);
    const filename = sanitizeFilename(remoteFilename(input.url));
    const displayName = storedDisplayName(segment, filename, fileId);
    const sql = await this.db();
    const parentId = await this.parentForNewFile(sql, ctx, input.parentId);
    await checkRemoteUrl(input.url, this.config.remote, 'request');
    await this.s3();
    const now = nowIso();
    const reservedOwner = this.quotaOwnerId(ctx);
    await sql.run(
      `INSERT INTO files (
        id, tenant_id, owner_id, original_name, display_name, parent_id, declared_mime, detected_mime, bytes, checksum,
        original_object_key, visibility, upload_state, processing_state, preset, metadata_json,
        pinned, created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'application/octet-stream', NULL, 0, NULL, NULL, ?, 'uploading', 'none', ?, ?, 0, ?, ?, NULL)`,
      [
        fileId,
        ctx.principal.tenantId,
        reservedOwner,
        filename,
        displayName,
        parentId,
        visibility,
        preset,
        JSON.stringify({
          ...hostMetadataRecord(input.attrs ?? input.metadata),
          filevoraSource: 'remote-url',
          ...(input.onDuplicate
            ? { filevoraOnDuplicate: input.onDuplicate }
            : {}),
          ...(await this.checkedWebhook(input.webhook)),
        }),
        now,
        now,
      ],
    );
    await sql.run('UPDATE files SET url_salt = ? WHERE id = ?', [
      this.freshSalt(),
      fileId,
    ]);
    if (wanted) await this.markDescribe(fileId);
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), this.config.remote.timeoutMs);
    this.remoteStops.add(stop);
    this.remoteProgress.set(fileId, { received: 0, total: null });
    const downloadStarted = Date.now();
    const task: Promise<void> = this.finishRemote(
      fileId,
      input.url,
      ctx,
      stop.signal,
      downloadStarted,
    ).finally(() => {
      clearTimeout(timer);
      this.remoteStops.delete(stop);
      this.remoteProgress.delete(fileId);
      this.remoteTasks.delete(task);
    });
    this.remoteTasks.add(task);
    await this.bumpUsageCache(ctx.principal.tenantId);
    return this.readFile(fileId, ctx);
  }

  private async finishRemote(
    fileId: string,
    url: string,
    ctx: RequestContext,
    signal: AbortSignal,
    startedAtMs: number,
  ): Promise<void> {
    let key: string | undefined;
    try {
      // Launched in the background from the `file.import` operation: the
      // download span starts while that span is still open and stays its
      // child in the same trace (it may end later, which OpenTelemetry
      // allows), so the request's trace shows the download. Work after the
      // import span ended never reuses it: `operation()` starts a new span
      // and `setAttributes` ignores an ended span. Only the host name is
      // recorded, never the path, query, or credentials. A failure
      // propagating out of the callback marks the span before the handling
      // below runs.
      const { remote, stored, objectKey } = await this.tel.span(
        'filevora.upload.download',
        () => ({ 'server.address': hostnameOnly(url) }),
        async (span) => {
          try {
            const remote = await downloadRemote({
              url,
              policy: this.config.remote,
              signal,
              onProgress: (received, total) => {
                this.remoteProgress.set(fileId, { received, total });
                const ratio = total && total > 0 ? received / total : 0;
                void recordProcessingProgress(fileId, ratio, startedAtMs, {
                  received,
                  total,
                }).catch(() => undefined);
              },
            });
            if (
              !mimeAllowed(remote.mime, this.config.defaults.allowedMimeTypes)
            ) {
              throw fail('UNSUPPORTED_MIME', {
                message: 'The remote file type is not allowed.',
                context: { detectedType: remote.mime },
              });
            }
            const objectKey = assetObjectKey(
              ctx.principal.tenantId,
              fileId,
              'original',
              extensionForMime(remote.mime),
            );
            key = objectKey;
            const storage = this.storage ?? (await this.s3());
            if (!storage) throw fail('STORAGE_UNAVAILABLE');
            const stored = await storage.putObject({
              key: objectKey,
              body: remote.bytes,
              contentType: remote.mime,
            });
            span.set({ 'filevora.bytes': stored.bytes });
            const maxFileBytes = this.maxFileBytesFor(ctx);
            if (stored.bytes > maxFileBytes) {
              throw fail('FILE_TOO_LARGE', {
                message: `The file is larger than the ${maxFileBytes} byte limit.`,
              });
            }
            assertDetectedSize(
              remote.mime,
              stored.bytes,
              this.config.safety.typeMaxBytes,
              maxFileBytes,
            );
            return { remote, stored, objectKey };
          } finally {
            span.set({ 'filevora.duration_ms': Date.now() - startedAtMs });
          }
        },
        { kind: 'client' },
      );
      const now = nowIso();
      const sql = await this.db();
      const metaRow = await sql.get<{
        owner_id: string;
        metadata_json: string;
      }>('SELECT owner_id, metadata_json FROM files WHERE id = ?', [fileId]);
      const onDuplicate = this.dedupOnDuplicateFromMeta(
        metaRow?.metadata_json ?? '{}',
      );
      const skipQuota = await this.shouldSkipQuotaForReturnExisting(ctx, sql, {
        fileId,
        ownerId: metaRow?.owner_id ?? this.quotaOwnerId(ctx),
        checksum: stored.checksum ?? '',
        bytes: stored.bytes,
        detectedMime: remote.mime,
        onDuplicate,
      });
      await sql.transaction(async () => {
        if (!skipQuota) {
          await this.assertQuota(ctx, stored.bytes, {
            sql,
            excludeFileId: fileId,
            mode: 'url',
          });
        }
        await sql.run(
          `UPDATE files SET detected_mime = ?, bytes = ?, checksum = ?, original_object_key = ?,
           updated_at = ? WHERE id = ?`,
          [remote.mime, stored.bytes, stored.checksum, objectKey, now, fileId],
        );
      });
      if (
        await this.acceptOriginal(fileId, objectKey, remote.mime, stored.bytes)
      ) {
        const presetRow = await (
          await this.db()
        ).get<{ preset: string | null }>(
          'SELECT preset FROM files WHERE id = ?',
          [fileId],
        );
        const deduped = await this.runDedupIfConfigured(
          {
            fileId,
            checksum: stored.checksum ?? '',
            bytes: stored.bytes,
            detectedMime: remote.mime,
            tempObjectKey: objectKey,
            onDuplicate,
          },
          ctx,
        );
        if (deduped) {
          await this.bumpUsageCache(ctx.principal.tenantId);
          recordUpload(
            this.tel,
            { mode: 'url', startedAt: startedAtMs },
            ctx.principal.tenantId,
            { bytes: stored.bytes, mime: remote.mime },
          );
          return;
        }
        const willQueueAsync =
          this.config.processing.mode !== 'sync' &&
          presetQueueAction(
            presetRow?.preset || this.config.defaults.preset,
            remote.mime,
            this.config.presets,
          ) !== 'skip';
        await (
          await this.db()
        ).run(
          willQueueAsync
            ? `UPDATE files SET upload_state = 'verified', processing_state = 'queued', updated_at = ? WHERE id = ?`
            : `UPDATE files SET upload_state = 'verified', updated_at = ? WHERE id = ?`,
          [nowIso(), fileId],
        );
        const queued = await this.enqueuePreset(fileId, remote.mime, ctx);
        if (!queued) await this.queueWebhook(fileId, ctx, 'upload.completed');
      }
      await this.finishDescribe(fileId);
      await this.bumpUsageCache(ctx.principal.tenantId);
      // Upload metrics (D17): download start to stored and verified.
      recordUpload(
        this.tel,
        { mode: 'url', startedAt: startedAtMs },
        ctx.principal.tenantId,
        { bytes: stored.bytes, mime: remote.mime },
      );
    } catch (error) {
      recordUpload(
        this.tel,
        { mode: 'url', startedAt: startedAtMs },
        ctx.principal.tenantId,
        { error },
      );
      if (key) await this.deleteIfUnshared(key);
      const code = isFileSdkError(error) ? error.code : 'REMOTE_URL_BLOCKED';
      const now = nowIso();
      const current = await (
        await this.db()
      ).get<{ metadata_json: string }>(
        'SELECT metadata_json FROM files WHERE id = ?',
        [fileId],
      );
      const meta = safeMeta(current?.metadata_json);
      // Drop reserved bytes. The object is gone; the row stays so progress
      // and get() can still report filevoraImportError.
      await (
        await this.db()
      ).run(
        `UPDATE files SET upload_state = 'expired', processing_state = 'failed', bytes = 0, metadata_json = ?, updated_at = ? WHERE id = ?`,
        [
          JSON.stringify({
            ...meta,
            filevoraSource: 'remote-url',
            filevoraImportError: code,
            ...quotaFailureMetadata(error),
          }),
          now,
          fileId,
        ],
      );
      await this.queueWebhook(fileId, ctx, 'processing.failed').catch(
        () => undefined,
      );
      await this.bumpUsageCache(ctx.principal.tenantId);
    }
  }

  private async s3(): Promise<NonNullable<FileService['storage']>> {
    if (this.storage?.capabilities().driver === 's3') return this.storage;
    const { createS3Storage } = await import('../storage/s3.js');
    this.storage = createS3Storage(this.config.storage.s3);
    return this.storage;
  }

  async partUploadUrls(
    sessionId: string,
    ctx: RequestContext,
  ): Promise<Record<string, string>> {
    return this.traced(ctx, 'upload.create', {}, () =>
      this.signSessionParts(sessionId, ctx),
    );
  }

  private async signSessionParts(
    sessionId: string,
    ctx: RequestContext,
  ): Promise<Record<string, string>> {
    const session = await this.requireSession(sessionId, ctx.principal);
    if (
      session.transport !== 's3-multipart' ||
      !session.storage_upload_id ||
      !session.object_key
    )
      return {};
    const storage = await this.s3();
    if (!storage.signUploadPart) return {};
    const urls: Record<string, string> = {};
    for (
      let partNumber = 1;
      partNumber <= session.part_count;
      partNumber += 1
    ) {
      const signed = await storage.signUploadPart({
        key: session.object_key,
        uploadId: session.storage_upload_id,
        partNumber,
        expiresInSeconds: this.config.storage.s3.uploadGrantTtlSeconds,
      });
      urls[String(partNumber)] = signed.url;
    }
    return urls;
  }

  private async completeS3(
    session: SessionRow,
    input: {
      parts?: Array<{ partNumber: number; etag: string }>;
      checksum?: string;
    },
    ctx: RequestContext,
  ): Promise<FileRecord> {
    const claimed = [...(input.parts ?? [])].sort(
      (left, right) => left.partNumber - right.partNumber,
    );
    const storage = await this.s3();
    if (
      claimed.length !== session.part_count ||
      !session.object_key ||
      !session.storage_upload_id ||
      !storage.completeMultipartUpload
    ) {
      throw fail('UPLOAD_PART_MISSING');
    }
    const objectKey = session.object_key;
    const uploadId = session.storage_upload_id;
    const completeMultipart = storage.completeMultipartUpload;
    const { stored, bytes, checksum } = await this.tel.span(
      'filevora.upload.assemble',
      {},
      async (span) => {
        const stored = await completeMultipart.call(storage, {
          key: objectKey,
          uploadId,
          parts: claimed,
        });
        span.set({
          'filevora.bytes': stored.bytes,
          'filevora.count': claimed.length,
        });
        if (stored.bytes !== session.declared_bytes)
          throw fail('UPLOAD_SIZE_MISMATCH');
        const stream = await storage.getObject(objectKey);
        const reader = stream.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          chunks.push(next.value);
          total += next.value.byteLength;
        }
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return { stored, bytes, checksum: sha256(bytes) };
      },
    );
    const detected = await this.tel.span(
      'filevora.upload.sniff',
      {},
      (span) => {
        const sniffed = sniffMime(bytes.subarray(0, 64));
        if (!sniffed) throw fail('UNSUPPORTED_MIME');
        span.set({ 'filevora.file.kind': fileKindOf(sniffed) });
        if (
          sniffed !== session.declared_mime &&
          !compatibleMime(session.declared_mime, sniffed)
        ) {
          throw fail('MIME_MISMATCH', {
            context: { declared: session.declared_mime, detected: sniffed },
          });
        }
        return sniffed;
      },
    );
    this.tel.setAttributes({
      'filevora.file.kind': fileKindOf(detected),
      'filevora.bytes': stored.bytes,
    });
    if (input.checksum && input.checksum.toLowerCase() !== checksum)
      throw fail('CHECKSUM_MISMATCH');
    const onDuplicate = this.dedupOnDuplicateFromMeta(session.metadata_json);
    const now = nowIso();
    const sql = await this.db();
    const skipQuota = await this.shouldSkipQuotaForReturnExisting(ctx, sql, {
      fileId: session.file_id,
      ownerId: session.owner_id,
      checksum,
      bytes: stored.bytes,
      detectedMime: detected,
      onDuplicate,
    });
    await sql.transaction(async () => {
      if (!skipQuota) {
        await this.assertQuota(ctx, stored.bytes, {
          sql,
          excludeFileId: session.file_id,
          mode: 'direct',
        });
      }
      await sql.run(
        `UPDATE files SET detected_mime = ?, bytes = ?, checksum = ?, original_object_key = ?, upload_state = 'verified', updated_at = ? WHERE id = ?`,
        [
          detected,
          stored.bytes,
          checksum,
          session.object_key,
          now,
          session.file_id,
        ],
      );
      await sql.run('UPDATE upload_sessions SET status = ? WHERE id = ?', [
        'verified',
        session.id,
      ]);
      await this.audit(sql, ctx.principal, session.file_id, 'upload.complete', {
        checksum,
        transport: 's3-multipart',
      });
    });
    assertDetectedSize(
      detected,
      stored.bytes,
      this.config.safety.typeMaxBytes,
      this.config.defaults.maxFileBytes,
    );
    if (
      await this.acceptOriginal(
        session.file_id,
        session.object_key ?? '',
        detected,
        stored.bytes,
        bytes,
      )
    ) {
      const deduped = await this.runDedupIfConfigured(
        {
          fileId: session.file_id,
          checksum,
          bytes: stored.bytes,
          detectedMime: detected,
          tempObjectKey: session.object_key,
          onDuplicate,
        },
        ctx,
      );
      if (deduped) {
        return this.finishDedupedUpload(deduped, session.file_id, ctx, {
          detectedMime: detected,
          bytes: stored.bytes,
          originalKey: session.object_key ?? '',
        });
      }
      await this.runVerifiedUploadPlaceholder(session.file_id, {
        detectedMime: detected,
        bytes: stored.bytes,
        originalKey: session.object_key ?? '',
      });
      const queued = await this.enqueuePreset(session.file_id, detected, ctx);
      if (!queued)
        await this.queueWebhook(session.file_id, ctx, 'upload.completed');
    }
    await this.finishDescribe(session.file_id);
    await this.bumpUsageCache(ctx.principal.tenantId);
    return this.readFileAfterVerifiedUpload(session.file_id, ctx, {
      detectedMime: detected,
      bytes: stored.bytes,
      originalKey: session.object_key ?? '',
    });
  }

  async getUpload(id: string, ctx: RequestContext): Promise<Upload> {
    return this.traced(ctx, 'upload.read', {}, async () =>
      this.mapSession(await this.requireSession(id, ctx.principal)),
    );
  }

  async writePart(
    sessionId: string,
    partNumber: number,
    body: Uint8Array,
    ctx: RequestContext,
  ): Promise<{ partNumber: number; etag: string; bytes: number }> {
    return this.traced(
      ctx,
      'upload.write',
      () => ({
        'filevora.upload.mode': 'chunked',
        'filevora.bytes': body?.byteLength,
      }),
      () => this.storePart(sessionId, partNumber, body, ctx),
    );
  }

  private async storePart(
    sessionId: string,
    partNumber: number,
    body: Uint8Array,
    ctx: RequestContext,
  ): Promise<{ partNumber: number; etag: string; bytes: number }> {
    const sql = await this.db();
    const session = await this.requireSession(sessionId, ctx.principal);
    this.tel.setAttributes({ 'filevora.file.id': session.file_id });
    await this.assertSessionOpen(session);
    if (
      !Number.isInteger(partNumber) ||
      partNumber < 1 ||
      partNumber > session.part_count
    ) {
      throw fail('UPLOAD_PART_MISSING', {
        message: 'The part number is outside the session.',
      });
    }
    const expected =
      partNumber === session.part_count
        ? session.declared_bytes - session.part_size * (session.part_count - 1)
        : session.part_size;
    if (body.byteLength !== expected) throw fail('UPLOAD_SIZE_MISMATCH');
    const key = assetObjectKey(
      session.tenant_id,
      session.file_id,
      `part-${partNumber}`,
      'bin',
    );
    await (
      await this.driver()
    ).putObject({ key, body, contentType: 'application/octet-stream' });
    const etag = sha256(body);
    const now = nowIso();
    await sql.transaction(async () => {
      await sql.run(
        'DELETE FROM upload_parts WHERE upload_session_id = ? AND part_number = ?',
        [session.id, partNumber],
      );
      await sql.run(
        `INSERT INTO upload_parts (upload_session_id, part_number, etag, checksum, bytes, object_key, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [session.id, partNumber, etag, etag, body.byteLength, key, now],
      );
      await sql.run('UPDATE upload_sessions SET status = ? WHERE id = ?', [
        'uploading',
        session.id,
      ]);
      await sql.run(
        'UPDATE files SET upload_state = ?, updated_at = ? WHERE id = ?',
        ['uploading', now, session.file_id],
      );
    });
    return { partNumber, etag, bytes: body.byteLength };
  }

  async completeUpload(
    sessionId: string,
    input: {
      parts?: Array<{ partNumber: number; etag: string }>;
      checksum?: string;
    },
    ctx: RequestContext,
  ): Promise<FileRecord> {
    return this.traced(ctx, 'upload.complete', {}, () =>
      this.meteredUpload(ctx, (probe) =>
        this.assembleUpload(sessionId, input, ctx, probe),
      ),
    );
  }

  private async assembleUpload(
    sessionId: string,
    input: {
      parts?: Array<{ partNumber: number; etag: string }>;
      checksum?: string;
    },
    ctx: RequestContext,
    probe?: UploadProbe,
  ): Promise<FileRecord> {
    const sql = await this.db();
    const session = await this.requireSession(sessionId, ctx.principal);
    this.tel.setAttributes({
      'filevora.upload.mode': sessionUploadMode(session.transport),
      'filevora.file.id': session.file_id,
    });
    if (probe) {
      probe.mode = sessionUploadMode(session.transport);
      probe.startedAt = Date.parse(session.created_at);
      // Completing a verified session again returns it: not a new upload.
      probe.skip = session.status === 'verified';
    }
    if (session.status === 'verified')
      return this.readFile(session.file_id, ctx);
    await this.assertSessionOpen(session);
    if (session.transport === 's3-multipart')
      return this.completeS3(session, input, ctx);
    const parts = await sql.all<PartRow>(
      'SELECT * FROM upload_parts WHERE upload_session_id = ? ORDER BY part_number ASC',
      [session.id],
    );
    if (parts.length !== session.part_count) throw fail('UPLOAD_PART_MISSING');
    for (let index = 0; index < session.part_count; index += 1) {
      if (parts[index]?.part_number !== index + 1)
        throw fail('UPLOAD_PART_MISSING');
    }
    if (input.parts) {
      for (const claimed of input.parts) {
        const stored = parts.find(
          (part) => part.part_number === claimed.partNumber,
        );
        if (!stored || stored.etag !== claimed.etag)
          throw fail('UPLOAD_PART_MISSING');
      }
    }
    const storedBytes = parts.reduce((sum, part) => sum + part.bytes, 0);
    if (storedBytes !== session.declared_bytes)
      throw fail('UPLOAD_SIZE_MISMATCH');
    const detected = await this.tel.span(
      'filevora.upload.sniff',
      {},
      async (span) => {
        const prefix = await (
          await this.driver()
        ).getObjectRange(parts[0]?.object_key ?? '', 0, 63);
        span.set({ 'filevora.bytes': prefix.byteLength });
        let sniffed = sniffMime(prefix);
        if (
          !sniffed &&
          session.declared_mime === 'text/csv' &&
          isMostlyText(prefix)
        )
          sniffed = 'text/csv';
        if (!sniffed) {
          throw fail('UNSUPPORTED_MIME', {
            message: 'The uploaded bytes did not match a supported type.',
          });
        }
        span.set({ 'filevora.file.kind': fileKindOf(sniffed) });
        if (
          sniffed !== session.declared_mime &&
          !compatibleMime(session.declared_mime, sniffed)
        ) {
          throw fail('MIME_MISMATCH', {
            context: { declared: session.declared_mime, detected: sniffed },
          });
        }
        if (!mimeAllowed(sniffed, this.config.defaults.allowedMimeTypes)) {
          throw fail('UNSUPPORTED_MIME', {
            context: { detectedType: sniffed },
          });
        }
        return sniffed;
      },
    );
    this.tel.setAttributes({
      'filevora.file.kind': fileKindOf(detected),
      'filevora.bytes': storedBytes,
    });
    assertDetectedSize(
      detected,
      storedBytes,
      this.config.safety.typeMaxBytes,
      this.config.defaults.maxFileBytes,
    );
    const originalKey = assetObjectKey(
      session.tenant_id,
      session.file_id,
      'original',
      extensionForMime(detected),
    );
    const storage = await this.driver();
    const assembled = await this.tel.span(
      'filevora.upload.assemble',
      {},
      async (span) => {
        const result = await concatStored(
          storage,
          parts.map((part) => part.object_key),
          originalKey,
        );
        span.set({
          'filevora.bytes': result.bytes,
          'filevora.count': parts.length,
        });
        if (result.bytes !== session.declared_bytes)
          throw fail('UPLOAD_SIZE_MISMATCH');
        const expectedChecksum = (
          input.checksum ?? session.checksum
        )?.toLowerCase();
        if (expectedChecksum && expectedChecksum !== result.checksum) {
          if (!(await contentOwnsKey(sql, originalKey))) {
            await storage.deleteObject(originalKey);
          }
          throw fail('CHECKSUM_MISMATCH');
        }
        return result;
      },
    );
    const onDuplicate = this.dedupOnDuplicateFromMeta(session.metadata_json);
    const now = nowIso();
    const skipQuota = await this.shouldSkipQuotaForReturnExisting(ctx, sql, {
      fileId: session.file_id,
      ownerId: session.owner_id,
      checksum: assembled.checksum,
      bytes: assembled.bytes,
      detectedMime: detected,
      onDuplicate,
    });
    await sql.transaction(async () => {
      if (!skipQuota) {
        await this.assertQuota(ctx, assembled.bytes, {
          sql,
          excludeFileId: session.file_id,
          mode: 'chunked',
        });
      }
      await sql.run(
        `UPDATE files SET detected_mime = ?, bytes = ?, checksum = ?, original_object_key = ?,
         upload_state = 'verified', updated_at = ? WHERE id = ?`,
        [
          detected,
          assembled.bytes,
          assembled.checksum,
          originalKey,
          now,
          session.file_id,
        ],
      );
      await sql.run('UPDATE upload_sessions SET status = ? WHERE id = ?', [
        'verified',
        session.id,
      ]);
      await this.audit(sql, ctx.principal, session.file_id, 'upload.complete', {
        checksum: assembled.checksum,
      });
    });
    await this.deleteUploadParts(
      storage,
      parts.map((part) => part.object_key),
    );
    if (
      await this.acceptOriginal(
        session.file_id,
        originalKey,
        detected,
        assembled.bytes,
      )
    ) {
      const deduped = await this.runDedupIfConfigured(
        {
          fileId: session.file_id,
          checksum: assembled.checksum,
          bytes: assembled.bytes,
          detectedMime: detected,
          tempObjectKey: originalKey,
          onDuplicate,
        },
        ctx,
      );
      if (deduped) {
        return this.finishDedupedUpload(deduped, session.file_id, ctx, {
          detectedMime: detected,
          bytes: assembled.bytes,
          originalKey,
        });
      }
      await this.runVerifiedUploadPlaceholder(session.file_id, {
        detectedMime: detected,
        bytes: assembled.bytes,
        originalKey,
      });
      const queued = await this.enqueuePreset(session.file_id, detected, ctx);
      if (!queued)
        await this.queueWebhook(session.file_id, ctx, 'upload.completed');
    }
    await this.finishDescribe(session.file_id);
    await this.bumpUsageCache(ctx.principal.tenantId);
    return this.readFileAfterVerifiedUpload(session.file_id, ctx, {
      detectedMime: detected,
      bytes: assembled.bytes,
      originalKey,
    });
  }

  async abortUpload(sessionId: string, ctx: RequestContext): Promise<void> {
    return this.traced(ctx, 'upload.abort', {}, () =>
      this.abortSession(sessionId, ctx),
    );
  }

  private async abortSession(
    sessionId: string,
    ctx: RequestContext,
  ): Promise<void> {
    const sql = await this.db();
    const session = await this.requireSession(sessionId, ctx.principal);
    this.tel.setAttributes({ 'filevora.file.id': session.file_id });
    if (session.status === 'verified')
      throw fail('INVALID_CONFIG', {
        message: 'A verified upload cannot be aborted.',
      });
    const parts = await sql.all<PartRow>(
      'SELECT * FROM upload_parts WHERE upload_session_id = ?',
      [session.id],
    );
    const storage = await this.driver();
    await this.deleteUploadParts(
      storage,
      parts.map((part) => part.object_key),
    );
    const now = nowIso();
    await sql.transaction(async () => {
      await sql.run('UPDATE upload_sessions SET status = ? WHERE id = ?', [
        'aborted',
        session.id,
      ]);
      await sql.run(
        `UPDATE files SET upload_state = 'aborted', deleted_at = ?, updated_at = ? WHERE id = ?`,
        [now, now, session.file_id],
      );
      await this.audit(
        sql,
        ctx.principal,
        session.file_id,
        'session.abort',
        {},
      );
    });
    await this.bumpUsageCache(ctx.principal.tenantId);
  }

  async get(
    fileId: string,
    ctx: RequestContext,
    opts?: GetFileOptions & { detailed?: boolean },
  ): Promise<FileRecord> {
    // Public entry point only: service methods and background work call the
    // private `readFile`, so a `get` never nests a `file.read` span inside
    // another operation or a worker job.
    return this.traced(
      ctx,
      'file.read',
      () => ({ 'filevora.file.id': fileId }),
      () => this.readFile(fileId, ctx, opts),
    );
  }

  private async readFile(
    fileId: string,
    ctx: RequestContext,
    opts?: GetFileOptions & { detailed?: boolean },
  ): Promise<FileRecord> {
    const visibility = opts?.includeTrashed
      ? NOT_TOMBSTONE_PREDICATE
      : LIVE_FILE_PREDICATE;
    const sql = await this.db();
    const row = await sql.get<FileRow>(
      `SELECT ${await assetStarSelect(sql)} FROM files WHERE id = ? AND tenant_id = ? AND ${visibility}`,
      [fileId, ctx.principal.tenantId],
    );
    if (!row || row.upload_state === 'aborted') throw fail('FILE_NOT_FOUND');
    const record = await mapFile(await this.db(), row);
    record.variants = await loadVariants(await this.db(), row.id);
    await attachTags(await this.db(), record);
    const favorite = await (
      await this.db()
    )
      .get<{ asset_id: string }>(
        'SELECT asset_id FROM filevora_asset_favorites WHERE tenant_id = ? AND principal_id = ? AND asset_id = ?',
        [ctx.principal.tenantId, ctx.principal.id, record.id],
      )
      .catch(() => undefined);
    record.favorited = Boolean(favorite);
    record.info = toAssetInfo(record, { detailed: opts?.detailed ?? true });
    await this.attachPlaceholders(await this.db(), [record], [row.content_id]);
    return record;
  }

  private async attachPlaceholders(
    sql: Sql,
    records: FileRecord[],
    contentIds: Array<string | null | undefined>,
  ): Promise<void> {
    if (!this.config.placeholders.enabled || records.length === 0) return;
    const map = await loadPlaceholdersByContentIds(
      sql,
      contentIds.filter((id): id is string => Boolean(id)),
    );
    applyPlaceholdersToRecords(records, contentIds, map);
  }

  /**
   * Read many assets in request order. Missing or deleted ids are skipped.
   * More than 20 ids return summary `asset` blocks instead of detailed ones.
   */
  async getMany(
    assetIds: string[],
    ctx: RequestContext,
    opts?: GetFileOptions,
  ): Promise<FileRecord[]> {
    return this.traced(ctx, 'file.read', {}, () =>
      this.readMany(assetIds, ctx, opts),
    );
  }

  private async readMany(
    assetIds: string[],
    ctx: RequestContext,
    opts?: GetFileOptions,
  ): Promise<FileRecord[]> {
    const ids = Array.isArray(assetIds) ? assetIds : [];
    const detailed = ids.length <= SUMMARY_BATCH_CAP;
    const assets: FileRecord[] = [];
    const contentIds: Array<string | null | undefined> = [];
    const sql = await this.db();
    const visibility = opts?.includeTrashed
      ? NOT_TOMBSTONE_PREDICATE
      : LIVE_FILE_PREDICATE;
    for (const id of ids) {
      if (typeof id !== 'string') continue;
      try {
        const row = await sql.get<FileRow>(
          `SELECT ${await assetStarSelect(sql)} FROM files WHERE id = ? AND tenant_id = ? AND ${visibility}`,
          [id, ctx.principal.tenantId],
        );
        if (!row || row.upload_state === 'aborted') continue;
        const record = await mapFile(sql, row);
        record.variants = await loadVariants(sql, row.id);
        await attachTags(sql, record);
        const favorite = await sql
          .get<{ asset_id: string }>(
            'SELECT asset_id FROM filevora_asset_favorites WHERE tenant_id = ? AND principal_id = ? AND asset_id = ?',
            [ctx.principal.tenantId, ctx.principal.id, record.id],
          )
          .catch(() => undefined);
        record.favorited = Boolean(favorite);
        record.info = toAssetInfo(record, { detailed });
        assets.push(record);
        contentIds.push(row.content_id);
      } catch (error) {
        if (!isFileSdkError(error) || error.code !== 'FILE_NOT_FOUND')
          throw error;
      }
    }
    await this.attachPlaceholders(sql, assets, contentIds);
    return assets;
  }

  async listFileIds(
    query: { limit?: number; cursor?: string },
    ctx: RequestContext,
  ): Promise<{ fileIds: string[]; nextCursor: string | null }> {
    const page = await this.listPage(query, ctx);
    return {
      fileIds: page.items.map((item) => item.id),
      nextCursor: page.nextCursor,
    };
  }

  async list(
    query: ListQueryInput,
    ctx: RequestContext,
  ): Promise<Page<FileRecord>> {
    return this.traced(ctx, 'file.list', {}, () => this.listPage(query, ctx));
  }

  /** Live tenant duplicates of one file (ADR 0039). Works when dedup.mode is off. */
  async findDuplicates(
    fileId: string,
    ctx: RequestContext,
  ): Promise<FileRecord[]> {
    return this.traced(
      ctx,
      'file.read',
      () => ({ 'filevora.file.id': fileId }),
      () => this.findDuplicatesPage(fileId, ctx),
    );
  }

  private async findDuplicatesPage(
    fileId: string,
    ctx: RequestContext,
  ): Promise<FileRecord[]> {
    const record = await this.readFile(fileId, ctx);
    if (
      ctx.authorize &&
      !(await canReadFile(ctx, fileId, record.ownerId, ctx.authorize))
    ) {
      throw fail('FORBIDDEN');
    }
    const checksum = record.checksum;
    if (!checksum) return [];
    const detectedMime = record.detectedMime ?? '';
    const sql = await this.db();
    const rows = await findLiveDuplicateRows(sql, {
      tenantId: ctx.principal.tenantId,
      excludeFileId: fileId,
      checksum,
      bytes: record.bytes,
      detectedMime,
    });
    const readable = await filterReadableFileIds(ctx, rows);
    const files: FileRecord[] = [];
    for (const id of readable) {
      files.push(await this.readFile(id, ctx));
    }
    return files;
  }

  /** Tenant duplicate groups (requires dedup.report). */
  async duplicateReport(
    ctx: RequestContext,
    options: DuplicateReportOptions = {},
  ): Promise<Page<DuplicateReportGroup>> {
    return this.traced(ctx, 'dedup.report', {}, () =>
      this.duplicateReportPage(ctx, options),
    );
  }

  private async duplicateReportPage(
    ctx: RequestContext,
    options: DuplicateReportOptions,
  ): Promise<Page<DuplicateReportGroup>> {
    const parsed = parseDuplicateReportQuery(options);
    const sql = await this.db();
    const { groups, nextCursor } = await queryDuplicateGroups(
      sql,
      ctx.principal.tenantId,
      parsed,
    );
    for (const group of groups) {
      const rows = await listGroupFileRows(
        sql,
        ctx.principal.tenantId,
        group,
        parsed.ownerId,
      );
      group.fileIds = await filterReadableFileIds(ctx, rows);
    }
    return { items: groups, nextCursor };
  }

  private async listPage(
    query: ListQueryInput,
    ctx: RequestContext,
  ): Promise<Page<FileRecord>> {
    const parsed = parseListQuery(query, this.config);
    if (parsed.parent && parsed.parent !== 'root') {
      await requireFolderInTenant(
        await this.db(),
        ctx.principal.tenantId,
        parsed.parent,
      );
    }
    const rows = await this.listStored(parsed, ctx);
    const sql = await this.db();
    const page: FileRecord[] = [];
    const slice = rows.slice(0, parsed.limit);
    const contentIds: Array<string | null | undefined> = [];
    for (const row of slice) {
      const record = await mapFile(sql, row);
      record.variants = await loadVariants(sql, row.id);
      await attachTags(sql, record);
      record.info = toAssetInfo(record, { detailed: true });
      page.push(record);
      contentIds.push(row.content_id);
    }
    await this.attachPlaceholders(sql, page, contentIds);
    const last = rows[parsed.limit - 1];
    const next =
      rows.length > parsed.limit && last
        ? parsed.parent
          ? encodeParentListCursor(
              parsed.parent,
              cursorValue(last, parsed.sort),
              last.id,
            )
          : encodeListCursor(cursorValue(last, parsed.sort), last.id)
        : null;
    return { items: page, nextCursor: next };
  }

  private readonly queryVectors = new QueryVectorCache();

  /**
   * Semantic search over described assets. Stored mode and a Gemini key are required.
   *
   * @experimental Shipped and tested, but excluded from the 1.0 semver stability promise.
   */
  async semanticSearch(
    input: SemanticSearchFilesInput,
    ctx: RequestContext,
  ): Promise<SemanticSearchFilesPage> {
    // Never the query text; only the result count.
    return this.traced(ctx, 'file.list', {}, async () => {
      const page = await this.searchSemantic(input, ctx);
      this.tel.setAttributes({ 'filevora.count': page.items.length });
      return page;
    });
  }

  private async searchSemantic(
    input: SemanticSearchFilesInput,
    ctx: RequestContext,
  ): Promise<SemanticSearchFilesPage> {
    const { descriptions, search } = this.config;
    if (!descriptions.apiKey) {
      throw fail('DESCRIPTION_NOT_CONFIGURED', {
        message: DESCRIPTION_KEY_MESSAGE,
      });
    }
    const parsed = parseSearchInput(input, {
      minScore: search.minScore,
      maxResults: search.maxResults,
      config: this.config,
    });
    // Trashed rows never appear in semantic search (embeddings stay for restore).
    parsed.filters.trashed = 'exclude';
    const fingerprint = fingerprintFor(
      parsed,
      search.embeddingModel,
      search.embeddingDimensions,
    );
    const cursor = parsed.cursor
      ? decodeSearchCursor(parsed.cursor, fingerprint)
      : undefined;
    const returned = cursor?.n ?? 0;
    const remaining = parsed.maxResults - returned;
    if (remaining <= 0) {
      throw fail('SEMANTIC_SEARCH_QUERY_INVALID', {
        message: CURSOR_MISMATCH_MESSAGE,
      });
    }
    const pageSize = Math.min(parsed.limit, remaining);
    const cacheKey = QueryVectorCache.key(
      search.embeddingModel,
      search.embeddingDimensions,
      parsed.query,
    );
    let queryBytes = this.queryVectors.get(cacheKey);
    if (!queryBytes) {
      queryBytes = await embedText(embedConfigFrom(this.config), {
        text: parsed.query,
        task: 'RETRIEVAL_QUERY',
      });
      this.queryVectors.set(cacheKey, queryBytes);
    }
    const sql = await this.db();
    const ranked = await rankEmbeddings({
      sql,
      tenantId: ctx.principal.tenantId,
      model: search.embeddingModel,
      dimensions: search.embeddingDimensions,
      queryVector: toFloat32(queryBytes),
      filters: parsed.filters,
      minScoreMicros: parsed.minScoreMicros,
      ...(cursor
        ? { after: { scoreMicros: cursor.s, assetId: cursor.id } }
        : {}),
      pageSize,
    });
    const rows = ranked.hits.length
      ? await sql.all<FileRow>(
          `SELECT ${await assetStarSelect(sql)} FROM files WHERE tenant_id = ? AND ${LIVE_FILE_PREDICATE} AND id IN (${ranked.hits.map(() => '?').join(', ')})`,
          [ctx.principal.tenantId, ...ranked.hits.map((hit) => hit.assetId)],
        )
      : [];
    const byId = new Map(rows.map((row) => [row.id, row]));
    const items: SemanticSearchFilesPage['items'] = [];
    const searchFiles: FileRecord[] = [];
    const contentIds: Array<string | null | undefined> = [];
    for (const hit of ranked.hits) {
      const row = byId.get(hit.assetId);
      if (!row) continue;
      const file = await mapFile(sql, row);
      file.variants = await loadVariants(sql, row.id);
      await attachTags(sql, file);
      file.info = toAssetInfo(file, { detailed: true });
      searchFiles.push(file);
      contentIds.push(row.content_id);
      items.push({ score: microsToScore(hit.scoreMicros), file });
    }
    await this.attachPlaceholders(sql, searchFiles, contentIds);
    const last = ranked.hits[ranked.hits.length - 1];
    const capped = ranked.hasMore && pageSize === remaining;
    return {
      items,
      nextCursor:
        ranked.hasMore && !capped && last
          ? encodeSearchCursor({
              v: 1,
              s: last.scoreMicros,
              id: last.assetId,
              n: returned + ranked.hits.length,
              qh: fingerprint,
            })
          : null,
      meta: {
        model: search.embeddingModel,
        dimensions: search.embeddingDimensions,
        minScore: parsed.minScore,
        maxResults: parsed.maxResults,
        candidatesScored: ranked.candidatesScored,
        capped,
      },
    };
  }

  private async listStored(
    query: ReturnType<typeof parseListQuery>,
    ctx: RequestContext,
  ): Promise<FileRow[]> {
    const sql = await this.db();
    const compiled = storedListSql(
      query,
      ctx.principal.tenantId,
      ctx.principal.id,
      await assetStarSelect(sql),
    );
    return sql.all<FileRow>(compiled.sql, compiled.params);
  }

  /**
   * Permanent delete (S3 objects, embeddings, variant tombstones, asset
   * tombstone, audit, delivery cache). Shared by DELETE, purge, emptyTrash,
   * and the retention sweep.
   *
   * Claims the row with a conditional UPDATE before removing object bytes so a
   * concurrent restore cannot leave a live file without storage.
   * Returns false when another writer already purged or restored the row.
   */
  private async purgeFile(
    row: FileRow,
    principal: Principal,
    auditAction: string = 'file.delete',
    details: Record<string, unknown> = {},
    opts: {
      onlyIfTrashed?: boolean;
      /** Sweep path: claim only expired trash (purge_after <= now). */
      requireExpired?: boolean;
      now?: string;
    } = {},
  ): Promise<PurgeFileResult | false> {
    const sql = await this.db();
    const now = opts.now ?? nowIso();
    const claimWhere = opts.requireExpired
      ? `id = ? AND ${TRASHED_FILE_PREDICATE} AND purge_after IS NOT NULL AND purge_after <= ?`
      : opts.onlyIfTrashed
        ? `id = ? AND ${TRASHED_FILE_PREDICATE}`
        : `id = ? AND ${NOT_TOMBSTONE_PREDICATE}`;
    const claimParams = opts.requireExpired
      ? [now, now, row.id, now]
      : [now, now, row.id];
    const trashExtras: WebhookBodyExtras = {
      trashReason: mapTrashReason(row.trash_reason),
      purgeAfter: row.purge_after ?? null,
    };
    let claimed = false;
    let contentId: string | null = null;
    let release = false;
    let purgedEvent: RecordedEvent | undefined;
    await sql.transaction(async () => {
      await sql.run(
        `UPDATE files SET deleted_at = ?, processing_state = 'deleted', updated_at = ?,
          trashed_at = NULL, purge_after = NULL, trash_reason = NULL, trashed_by = NULL
         WHERE ${claimWhere}`,
        claimParams,
      );
      const updated = await sql.get<FileRow>(
        'SELECT * FROM files WHERE id = ?',
        [row.id],
      );
      if (!updated || updated.deleted_at !== now) return;
      claimed = true;
      contentId = updated.content_id ?? null;
      if (contentId) {
        const detached = await detachContent(sql, contentId);
        release = detached.release;
      }
      await sql.run(
        `UPDATE variants SET status = 'deleted' WHERE file_id = ?`,
        [row.id],
      );
      await sql.run(
        'DELETE FROM filevora_asset_embeddings WHERE asset_id = ?',
        [row.id],
      );
      await this.audit(sql, principal, row.id, auditAction, details);
      if (auditAction === 'file.purge') {
        purgedEvent = await this.recordLifecycleEvent(
          sql,
          row.id,
          { principal },
          'file.purged',
          trashExtras,
        );
      }
    });
    if (!claimed) return false;
    const exclusive = await this.deleteAssetObjects(
      row.tenant_id,
      row.id,
      row.original_object_key,
      contentId,
    );
    let bytesFreed = exclusive.bytesFreed;
    let contentStillReferenced = false;
    if (contentId) {
      if (release) {
        const finalized = await finalizeContentRelease(
          sql,
          await this.driver(),
          contentId,
        );
        if (finalized.released) bytesFreed += finalized.bytesFreed;
        else contentStillReferenced = true;
      } else {
        contentStillReferenced = true;
      }
    }
    await invalidateDeliveryCache(row.tenant_id, row.id);
    await this.bumpUsageCache(row.tenant_id);
    await this.deliverLifecycleEvent(purgedEvent);
    if (!contentId) return {};
    return { bytesFreed, contentStillReferenced };
  }

  async delete(
    fileId: string,
    ctx: RequestContext,
    opts?: DeleteFileOptions,
  ): Promise<PurgeFileResult> {
    return this.traced(ctx, 'file.delete', { 'filevora.file.id': fileId }, () =>
      this.deleteFile(fileId, ctx, opts),
    );
  }

  private async deleteFile(
    fileId: string,
    ctx: RequestContext,
    opts?: DeleteFileOptions,
  ): Promise<PurgeFileResult> {
    assertTrashRetentionDays(ctx.policy);
    const permanent =
      opts?.permanent === true ||
      !trashEnabledFor(ctx.policy, this.config.trash.enabled);
    if (!permanent) {
      await this.trashFile(fileId, ctx);
      return {};
    }
    const sql = await this.db();
    const row = await sql.get<FileRow>(
      `SELECT * FROM files WHERE id = ? AND tenant_id = ? AND ${NOT_TOMBSTONE_PREDICATE}`,
      [fileId, ctx.principal.tenantId],
    );
    if (!row) throw fail('FILE_NOT_FOUND');
    const purged = await this.purgeFile(row, ctx.principal, 'file.delete');
    if (!purged) throw fail('FILE_NOT_FOUND');
    return purged;
  }

  async trash(fileId: string, ctx: RequestContext): Promise<FileRecord> {
    return this.traced(ctx, 'file.trash', { 'filevora.file.id': fileId }, () =>
      this.trashFile(fileId, ctx),
    );
  }

  private async trashFile(
    fileId: string,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    assertTrashRetentionDays(ctx.policy);
    assertExplicitTrashAllowed(ctx.policy);
    const sql = await this.db();
    const row = await sql.get<FileRow>(
      `SELECT * FROM files WHERE id = ? AND tenant_id = ? AND ${NOT_TOMBSTONE_PREDICATE}`,
      [fileId, ctx.principal.tenantId],
    );
    if (!row || row.upload_state === 'aborted') throw fail('FILE_NOT_FOUND');
    if (row.trashed_at) {
      return this.readFile(fileId, ctx, { includeTrashed: true });
    }
    if (row.upload_state !== 'verified') {
      throw fail('TRASH_INCOMPLETE_UPLOAD', {
        context: { fileId, uploadState: row.upload_state },
      });
    }
    const now = nowIso();
    const purgeAfter = addSeconds(
      now,
      trashRetentionDaysFor(ctx.policy, this.config.trash.retentionDays) *
        86_400,
    );
    const salt = this.freshSalt();
    let applied = false;
    let trashedEvent: RecordedEvent | undefined;
    await sql.transaction(async () => {
      await sql.run(
        `UPDATE files SET trashed_at = ?, purge_after = ?, trash_reason = ?, trashed_by = ?,
          url_salt = ?, updated_at = ?
         WHERE id = ? AND ${LIVE_FILE_PREDICATE}`,
        [
          now,
          purgeAfter,
          'user' satisfies TrashReason,
          ctx.principal.id,
          salt,
          now,
          row.id,
        ],
      );
      const updated = await sql.get<FileRow>(
        'SELECT * FROM files WHERE id = ?',
        [row.id],
      );
      if (!updated || updated.deleted_at) throw fail('FILE_NOT_FOUND');
      // Concurrent trash won: treat as the documented no-op (do not extend purge_after).
      if (updated.trashed_at && updated.url_salt !== salt) return;
      if (!updated.trashed_at) throw fail('FILE_NOT_FOUND');
      applied = true;
      await this.audit(
        sql,
        ctx.principal,
        row.id,
        'file.trash',
        bulkAuditDetails(ctx, {
          trashReason: 'user',
          purgeAfter,
        }),
      );
      // Outbox: the public event commits with the trash itself.
      trashedEvent = await this.recordLifecycleEvent(
        sql,
        row.id,
        ctx,
        'file.trashed',
        { trashReason: 'user', purgeAfter },
      );
    });
    // Delivery revocation: rotating url_salt invalidates HMAC /content, proxy, tickets,
    // and /public immediately. Cached delivery maps are dropped. Minting while trashed
    // fails via live-file get()/LIVE_FILE_PREDICATE.
    // S3 caveat: already-issued S3 presigned URLs cannot be revoked before their TTL;
    // hosts that need instant cut-off should use proxy delivery (signProxyUrl).
    await invalidateDeliveryCache(row.tenant_id, row.id);
    if (applied) {
      this.countTrash('trash', 'user', 1, row.tenant_id);
      await this.bumpUsageCache(row.tenant_id);
      await this.cancelJobsForTrashedFile(row, ctx);
      await this.deliverLifecycleEvent(trashedEvent);
    }
    return this.readFile(fileId, ctx, { includeTrashed: true });
  }

  async restore(fileId: string, ctx: RequestContext): Promise<FileRecord> {
    return this.traced(
      ctx,
      'file.restore',
      { 'filevora.file.id': fileId },
      () => this.restoreFile(fileId, ctx),
    );
  }

  private async restoreFile(
    fileId: string,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    assertExplicitTrashAllowed(ctx.policy);
    assertTrashRetentionDays(ctx.policy);
    const sql = await this.db();
    const row = await sql.get<FileRow>(
      `SELECT * FROM files WHERE id = ? AND tenant_id = ? AND ${NOT_TOMBSTONE_PREDICATE}`,
      [fileId, ctx.principal.tenantId],
    );
    if (!row || row.upload_state === 'aborted') throw fail('FILE_NOT_FOUND');
    if (!row.trashed_at) {
      return this.readFile(fileId, ctx);
    }
    const now = nowIso();
    if (row.purge_after && now >= row.purge_after) {
      throw fail('TRASH_EXPIRED', {
        context: { fileId, purgeAfter: row.purge_after },
      });
    }
    // Fresh salt so pre-trash HMAC/proxy/ticket/public links stay dead after restore.
    const salt = this.freshSalt();
    let applied = false;
    let restoredEvent: RecordedEvent | undefined;
    await sql.transaction(async () => {
      await sql.run(
        `UPDATE files SET trashed_at = NULL, purge_after = NULL, trash_reason = NULL,
          trashed_by = NULL, url_salt = ?, updated_at = ?
         WHERE id = ? AND ${TRASHED_FILE_PREDICATE}
           AND (purge_after IS NULL OR purge_after > ?)`,
        [salt, now, row.id, now],
      );
      const updated = await sql.get<FileRow>(
        'SELECT * FROM files WHERE id = ?',
        [row.id],
      );
      if (!updated || updated.deleted_at) throw fail('FILE_NOT_FOUND');
      if (updated.trashed_at) {
        if (updated.purge_after && now >= updated.purge_after) {
          throw fail('TRASH_EXPIRED', {
            context: { fileId, purgeAfter: updated.purge_after },
          });
        }
        throw fail('FILE_NOT_FOUND');
      }
      // Concurrent restore already cleared trash: live no-op, skip duplicate audit.
      if (updated.url_salt !== salt) return;
      applied = true;
      await this.audit(
        sql,
        ctx.principal,
        row.id,
        'file.restore',
        bulkAuditDetails(ctx, {
          ...(row.trash_reason
            ? { trashReason: mapTrashReason(row.trash_reason) }
            : {}),
        }),
      );
      restoredEvent = await this.recordLifecycleEvent(
        sql,
        row.id,
        ctx,
        'file.restored',
      );
    });
    await invalidateDeliveryCache(row.tenant_id, row.id);
    if (applied) {
      this.countTrash('restore', 'user', 1, row.tenant_id);
      await this.bumpUsageCache(row.tenant_id);
      await this.resumeProcessingAfterRestore(fileId, ctx);
      await this.deliverLifecycleEvent(restoredEvent);
    }
    return this.readFile(fileId, ctx);
  }

  async purge(fileId: string, ctx: RequestContext): Promise<PurgeFileResult> {
    return this.traced(ctx, 'file.purge', { 'filevora.file.id': fileId }, () =>
      this.purgeOne(fileId, ctx),
    );
  }

  private async purgeOne(
    fileId: string,
    ctx: RequestContext,
  ): Promise<PurgeFileResult> {
    const sql = await this.db();
    const row = await sql.get<FileRow>(
      `SELECT * FROM files WHERE id = ? AND tenant_id = ? AND ${NOT_TOMBSTONE_PREDICATE}`,
      [fileId, ctx.principal.tenantId],
    );
    if (!row) throw fail('FILE_NOT_FOUND');
    const purged = await this.purgeFile(
      row,
      ctx.principal,
      'file.purge',
      bulkAuditDetails(ctx, {
        fromTrash: Boolean(row.trashed_at),
      }),
    );
    if (!purged) throw fail('FILE_NOT_FOUND');
    this.countTrash('purge', 'user', 1, row.tenant_id);
    return purged;
  }

  async emptyTrash(
    ctx: RequestContext,
    options: EmptyTrashOptions = {},
  ): Promise<EmptyTrashReport> {
    return this.traced(ctx, 'trash.empty', {}, async () => {
      const report = await this.purgeTrash(ctx, options);
      // Files purged (would be purged, in a dry run).
      this.tel.setAttributes({ 'filevora.count': report.filesPurged });
      return report;
    });
  }

  private async purgeTrash(
    ctx: RequestContext,
    options: EmptyTrashOptions,
  ): Promise<EmptyTrashReport> {
    assertExplicitTrashAllowed(ctx.policy);
    assertTrashRetentionDays(ctx.policy);
    const sql = await this.db();
    const params: unknown[] = [ctx.principal.tenantId];
    let query = `SELECT * FROM files WHERE tenant_id = ? AND ${TRASHED_FILE_PREDICATE}`;
    if (options.ownerId) {
      query += ' AND owner_id = ?';
      params.push(options.ownerId);
    }
    const rows = await sql.all<FileRow>(query, params);
    if (options.dryRun) {
      const items = rows.map((row) => ({
        fileId: row.id,
        bytes: row.bytes,
      }));
      return {
        dryRun: true,
        filesPurged: items.length,
        bytesPurged: items.reduce((sum, item) => sum + item.bytes, 0),
        items,
      };
    }
    const items: EmptyTrashReport['items'] = [];
    for (const row of rows) {
      const purged = await this.purgeFile(
        row,
        ctx.principal,
        'file.purge',
        { emptyTrash: true },
        { onlyIfTrashed: true },
      );
      if (purged) items.push({ fileId: row.id, bytes: row.bytes });
    }
    const bytesPurged = items.reduce((sum, item) => sum + item.bytes, 0);
    this.countTrash('empty', 'user', items.length, ctx.principal.tenantId);
    await this.audit(sql, ctx.principal, '', 'trash.empty', {
      filesPurged: items.length,
      bytesPurged,
      ...(options.ownerId ? { ownerId: options.ownerId } : {}),
    });
    return {
      dryRun: false,
      filesPurged: items.length,
      bytesPurged,
      items,
    };
  }

  /**
   * Permanently delete trashed files whose purge_after has elapsed.
   * Scoped to the request tenant. Does not run retention max-age/unused.
   */
  async purgeExpiredTrash(
    opts: { dryRun?: boolean } = {},
    ctx: RequestContext,
  ): Promise<PurgeExpiredTrashReport> {
    // Not a route operation: an internal span (D5), the caller's child.
    return this.tel.span('filevora.trash.purge_expired', {}, async (span) => {
      const report = await this.purgeExpired(opts, ctx);
      span.set({ 'filevora.count': report.filesPurged });
      return report;
    });
  }

  private async purgeExpired(
    opts: { dryRun?: boolean },
    ctx: RequestContext,
  ): Promise<PurgeExpiredTrashReport> {
    const sql = await this.db();
    const now = nowIso();
    const rows = await sql.all<FileRow>(
      `SELECT * FROM files WHERE tenant_id = ? AND ${TRASHED_FILE_PREDICATE}
        AND purge_after IS NOT NULL AND purge_after <= ?`,
      [ctx.principal.tenantId, now],
    );
    if (opts.dryRun) {
      const items = rows.map((row) => ({
        fileId: row.id,
        bytes: row.bytes,
      }));
      return {
        dryRun: true,
        filesPurged: items.length,
        bytesPurged: items.reduce((sum, item) => sum + item.bytes, 0),
        items,
      };
    }
    const items: PurgeExpiredTrashReport['items'] = [];
    for (const row of rows) {
      const purged = await this.purgeFile(
        row,
        ctx.principal,
        'file.purge',
        { retention: true, reason: 'trash-expired' },
        { requireExpired: true, now },
      );
      if (purged) items.push({ fileId: row.id, bytes: row.bytes });
    }
    this.countTrash('purge', 'expired', items.length, ctx.principal.tenantId);
    return {
      dryRun: false,
      filesPurged: items.length,
      bytesPurged: items.reduce((sum, item) => sum + item.bytes, 0),
      items,
    };
  }

  /**
   * Tenant (or owner) usage report. Reads an optional Redis cache under
   * `filevora:usage:v2:` when `usage.cacheTtlSeconds` > 0. Pass `fresh: true`
   * to bypass. Quota enforcement never uses this cache.
   */
  async getUsage(
    ctx: RequestContext,
    options: GetUsageOptions = {},
  ): Promise<UsageReport> {
    return this.traced(ctx, 'usage.read', {}, () =>
      this.readUsage(ctx, options),
    );
  }

  private async readUsage(
    ctx: RequestContext,
    options: GetUsageOptions,
    /** False for the per-tenant reads of `getUsageAll` (one span, many tenants). */
    recordCacheHit = true,
  ): Promise<UsageReport> {
    const tenantId = ctx.principal.tenantId;
    const ownerId = options.ownerId?.trim() || undefined;
    const ttl = this.config.usage.cacheTtlSeconds;
    const scope = queueScope(this.config);
    const cacheKey = usageCacheKey(tenantId, ownerId, scope);
    if (!options.fresh && ttl > 0) {
      const cached = await readUsageCache<UsageReport>(cacheKey);
      const hit = Boolean(cached && cached.schemaVersion === 1);
      // Set only when the cache was consulted.
      if (recordCacheHit) {
        this.tel.setAttributes({ 'filevora.usage.cache_hit': hit });
      }
      if (cached && hit) {
        return { ...cached, cached: true };
      }
    }
    const sql = await this.db();
    const report = await this.tel.span('filevora.usage.compute', {}, () =>
      computeUsageReport(sql, {
        tenantId,
        ...(ownerId ? { ownerId } : {}),
        resolved: this.resolvedQuota(ctx),
      }),
    );
    if (ttl > 0) await writeUsageCache(cacheKey, report, ttl);
    return report;
  }

  /**
   * Operator listing: page through tenants that have files and report usage
   * for each. Does not load every tenant into memory at once.
   */
  async getUsageAll(
    ctx: RequestContext,
    opts: { limit?: number; cursor?: string; fresh?: boolean } = {},
  ): Promise<{
    items: UsageReport[];
    nextCursor: string | null;
  }> {
    return this.traced(ctx, 'usage.read', {}, async () => {
      const result = await this.readUsageAll(ctx, opts);
      this.tel.setAttributes({ 'filevora.count': result.items.length });
      return result;
    });
  }

  private async readUsageAll(
    ctx: RequestContext,
    opts: { limit?: number; cursor?: string; fresh?: boolean },
  ): Promise<{
    items: UsageReport[];
    nextCursor: string | null;
  }> {
    const sql = await this.db();
    const page = await listUsageTenantIds(sql, {
      limit: opts.limit ?? 50,
      ...(opts.cursor ? { after: opts.cursor } : {}),
    });
    const items: UsageReport[] = [];
    for (const tenantId of page.tenantIds) {
      items.push(
        await this.readUsage(
          {
            principal: { id: ctx.principal.id, tenantId },
            ...(ctx.policy ? { policy: ctx.policy } : {}),
          },
          { fresh: opts.fresh === true },
          false,
        ),
      );
    }
    return { items, nextCursor: page.nextCursor };
  }

  /** Counts and bytes of trashed files, optionally scoped to one tenant. */
  async trashStats(
    ctx: RequestContext,
    opts: { allTenants?: boolean } = {},
  ): Promise<TrashStatsReport> {
    const sql = await this.db();
    const now = nowIso();
    const rows = opts.allTenants
      ? await sql.all<{
          tenant_id: string;
          bytes: number;
          purge_after: string | null;
        }>(
          `SELECT tenant_id, bytes, purge_after FROM files WHERE ${TRASHED_FILE_PREDICATE}`,
        )
      : await sql.all<{
          tenant_id: string;
          bytes: number;
          purge_after: string | null;
        }>(
          `SELECT tenant_id, bytes, purge_after FROM files
           WHERE tenant_id = ? AND ${TRASHED_FILE_PREDICATE}`,
          [ctx.principal.tenantId],
        );
    const byTenant = new Map<
      string,
      {
        tenantId: string;
        files: number;
        bytes: number;
        expiredFiles: number;
        expiredBytes: number;
      }
    >();
    for (const row of rows) {
      const current = byTenant.get(row.tenant_id) ?? {
        tenantId: row.tenant_id,
        files: 0,
        bytes: 0,
        expiredFiles: 0,
        expiredBytes: 0,
      };
      current.files += 1;
      current.bytes += row.bytes;
      if (row.purge_after && row.purge_after <= now) {
        current.expiredFiles += 1;
        current.expiredBytes += row.bytes;
      }
      byTenant.set(row.tenant_id, current);
    }
    const tenants = [...byTenant.values()].sort((a, b) =>
      a.tenantId.localeCompare(b.tenantId),
    );
    return {
      tenants,
      totalFiles: tenants.reduce((sum, item) => sum + item.files, 0),
      totalBytes: tenants.reduce((sum, item) => sum + item.bytes, 0),
    };
  }

  async trashMany(
    fileIds: string[],
    ctx: RequestContext,
  ): Promise<BatchFileOpResult[]> {
    return this.traced(
      ctx,
      'file.trash',
      { 'filevora.count': Array.isArray(fileIds) ? fileIds.length : 0 },
      () => {
        assertTrashRetentionDays(ctx.policy);
        assertExplicitTrashAllowed(ctx.policy);
        return this.runBatchFileOp(fileIds, (fileId) =>
          this.trashFile(fileId, ctx),
        );
      },
    );
  }

  async restoreMany(
    fileIds: string[],
    ctx: RequestContext,
  ): Promise<BatchFileOpResult[]> {
    return this.traced(
      ctx,
      'file.restore',
      { 'filevora.count': Array.isArray(fileIds) ? fileIds.length : 0 },
      () => {
        assertExplicitTrashAllowed(ctx.policy);
        assertTrashRetentionDays(ctx.policy);
        return this.runBatchFileOp(fileIds, (fileId) =>
          this.restoreFile(fileId, ctx),
        );
      },
    );
  }

  async bulk(
    input: BulkInput,
    ctx: RequestContext,
  ): Promise<BulkResult | BulkJobRef> {
    const bulkOp = `bulk.${input.operation}` as FileOperation;
    return this.traced(
      ctx,
      bulkOp,
      () => ({}),
      () => this.runBulk(input, ctx),
    );
  }

  async getBulk(bulkId: string, ctx: RequestContext): Promise<BulkResult> {
    return this.traced(ctx, 'bulk.read', { 'filevora.count': 1 }, async () => {
      const sql = await this.db();
      const row = await getBulkRunRow(sql, bulkId, ctx.principal.tenantId);
      if (!row) throw fail('NOT_FOUND', { message: 'Bulk run not found.' });
      if (!row.report_json) {
        return {
          bulkId: row.id,
          operation: row.operation,
          mode: row.mode === 'async' ? 'async' : 'sync',
          state: row.state,
          total: 0,
          succeeded: 0,
          failed: 0,
          skipped: 0,
          items: [],
          startedAt: row.created_at,
        };
      }
      const report = JSON.parse(row.report_json) as BulkResult;
      return { ...report, bulkId: row.id, operation: row.operation };
    });
  }

  async createArchive(
    input: ArchiveCreateInput & { baseUrl?: string },
    ctx: RequestContext,
  ): Promise<ArchiveGrant> {
    return this.traced(ctx, 'archive.create', {}, async () => {
      const baseUrl =
        input.baseUrl ?? this.config.publicBaseUrl ?? 'http://127.0.0.1';
      const sql = await this.db();
      return mintArchiveGrant({
        config: this.config,
        sql,
        ctx,
        body: input,
        listIds: (query) => this.listFileIds(query, ctx),
        signingSecret: this.signingKeys()[0] ?? '',
        baseUrl,
        dispatchPrepareJob: async ({ archiveId, jobId }) => {
          await this.dispatchJob({
            id: jobId,
            fileId: archiveId,
            tenantId: ctx.principal.tenantId,
            type: ARCHIVE_JOB_TYPE,
            payload: {
              schemaVersion: 1,
              archiveId,
              principal: ctx.principal,
            },
            maxAttempts: this.config.queue.maxAttempts,
            requestedBy: ctx.principal.id,
          });
        },
        preparedGrantUrl: async (archiveId) => {
          const row = await getArchiveRow(
            sql,
            archiveId,
            ctx.principal.tenantId,
          );
          if (row?.status !== 'ready' || !row.prepared_key) return undefined;
          const storage = await this.driver();
          const signed = await signPreparedArchiveDownload({
            config: this.config,
            storage,
            row,
            expiresInSeconds: input.expiresInSeconds,
          });
          return signed.url;
        },
      });
    });
  }

  async getArchive(
    archiveId: string,
    ctx: RequestContext,
  ): Promise<ArchiveStatusReport> {
    return this.traced(
      ctx,
      'archive.read',
      { 'filevora.count': 1 },
      async () => {
        await assertArchiveOperationAuthorized(ctx, 'archive.read');
        const sql = await this.db();
        const row = await getArchiveRow(sql, archiveId, ctx.principal.tenantId);
        if (!row) throw fail('NOT_FOUND', { message: 'Archive not found.' });
        const items = parseArchiveItems(row.items_json);
        const report: ArchiveStatusReport = {
          archiveId: row.id,
          status: row.status,
          mode: row.mode,
          filename: row.filename,
          fileCount: items.length,
          totalBytes: row.total_bytes,
          skipped: parseArchiveSkipped(row.skipped_json),
          expiresAt: row.expires_at,
          createdAt: row.created_at,
        };
        if (
          row.mode === 'prepared' &&
          row.status === 'ready' &&
          row.prepared_key
        ) {
          const storage = await this.driver();
          const signed = await signPreparedArchiveDownload({
            config: this.config,
            storage,
            row,
          });
          report.url = signed.url;
        }
        return report;
      },
    );
  }

  async cancelArchive(
    archiveId: string,
    ctx: RequestContext,
  ): Promise<ArchiveStatusReport> {
    return this.traced(
      ctx,
      'archive.cancel',
      { 'filevora.count': 1 },
      async () => {
        await assertArchiveOperationAuthorized(ctx, 'archive.cancel');
        const sql = await this.db();
        const row = await getArchiveRow(sql, archiveId, ctx.principal.tenantId);
        if (!row) throw fail('NOT_FOUND', { message: 'Archive not found.' });
        if (row.status === 'cancelled' || row.status === 'expired') {
          return this.getArchive(archiveId, ctx);
        }
        if (row.status !== 'preparing' && row.status !== 'ready') {
          throw fail('INVALID_CONFIG', {
            message: 'Only preparing or ready archives can be cancelled.',
          });
        }
        const jobs = await sql.all<{ id: string }>(
          `SELECT id FROM filevora_jobs
         WHERE file_id = ? AND type = ? AND state IN ('queued', 'running')
         ORDER BY queued_at DESC`,
          [archiveId, ARCHIVE_JOB_TYPE],
        );
        for (const job of jobs) {
          await this.stopJob(job.id, ctx).catch(() => undefined);
        }
        const storage = await this.driver();
        if (row.prepared_key) {
          await storage.deleteObject(row.prepared_key).catch(() => undefined);
        } else if (row.mode === 'prepared') {
          await storage
            .deleteObject(preparedArchiveObjectKey(row.tenant_id, row.id))
            .catch(() => undefined);
        }
        await updateArchiveRow(sql, archiveId, {
          status: 'cancelled',
          preparedKey: null,
        });
        return this.getArchive(archiveId, ctx);
      },
    );
  }

  async openArchiveStream(
    token: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<OpenedArchiveStream> {
    const sql = await this.db();
    const storage = await this.driver();
    const tel = this.tel;
    const startedAt = Date.now();
    return tel.span('filevora.archive.stream', {}, async (span) => {
      const opened = await openArchiveZipStream({
        token,
        signingSecrets: this.signingKeys(),
        sql,
        storage,
        limiter: this.archiveLimiter(),
        principalFromRow: (tenantId, principalId) => ({
          principal: { id: principalId, tenantId },
        }),
        touchFileAccess: (fileId) => this.touchAccess(fileId),
        placeholdersEnabled: this.config.placeholders.enabled,
        signal: options.signal,
      });
      span.set({
        'filevora.count': opened.fileCount,
        'filevora.bytes': opened.contentLength,
        'filevora.tenant.id': opened.tenantId,
      });
      const finish = (outcome: string) => {
        recordArchiveStreamMetrics(tel, {
          fileCount: opened.fileCount,
          bytes: opened.contentLength,
          durationSeconds: Math.max(0, Date.now() - startedAt) / 1000,
          outcome,
          tenantId: opened.tenantId,
        });
        span.set({ 'filevora.outcome': outcome });
      };
      opened.stream.once('close', () => finish('success'));
      opened.stream.once('error', () => finish('error'));
      return opened;
    });
  }

  private async runBulk(
    input: BulkInput,
    ctx: RequestContext,
  ): Promise<BulkResult | BulkJobRef> {
    assertPurgeConfirm(input);
    assertBulkAtomicAllowed(input.operation, input.atomic === true);
    const bodyHash = bulkRequestBodyHash(input, ctx.principal.id);
    const sql = await this.db();
    if (input.idempotencyKey) {
      const prior = await findBulkRunByIdempotencyKey(
        sql,
        ctx.principal.tenantId,
        input.idempotencyKey,
      );
      if (prior) {
        const storedHash = readBulkBodyHash(prior.params_json);
        if (storedHash !== bodyHash) {
          throw fail('IDEMPOTENCY_CONFLICT');
        }
        if (prior.mode === 'async') {
          if (prior.job_id) {
            return { bulkId: prior.id, jobId: prior.job_id };
          }
          if (prior.report_json) {
            return JSON.parse(prior.report_json) as BulkResult;
          }
          return {
            bulkId: prior.id,
            jobId: prior.job_id ?? '',
          };
        }
        if (prior.report_json) {
          return JSON.parse(prior.report_json) as BulkResult;
        }
      }
    }
    const selection = await resolveBulkSelection(input, {
      config: this.config,
      listIds: (query) => this.listFileIds(query, ctx),
    });
    const mode = input.mode ?? 'auto';
    const useAsync =
      mode === 'async' ||
      (mode !== 'sync' &&
        selection.fileIds.length > this.config.bulk.maxSyncItems);
    if (input.atomic === true && useAsync) {
      throw fail('INVALID_CONFIG', {
        message: 'atomic bulk mode is not supported for async execution.',
      });
    }
    await assertBulkRequestAuthorized(ctx, input.operation);
    const deniedFileIds = await deniedBulkItems(
      this,
      ctx,
      input.operation,
      selection.fileIds,
    );
    if (useAsync) {
      return this.startBulkAsync(
        input,
        ctx,
        selection,
        deniedFileIds,
        bodyHash,
      );
    }
    return this.bulkSyncPage(input, ctx, selection, deniedFileIds, bodyHash);
  }

  private async bulkSyncPage(
    input: BulkInput,
    ctx: RequestContext,
    selection: Awaited<ReturnType<typeof resolveBulkSelection>>,
    deniedFileIds: ReadonlySet<string>,
    bodyHash: string,
  ): Promise<BulkResult | BulkJobRef> {
    const bulkId = createId('blk');
    const startedAt = selection.snapshotAt;
    const params = parseBulkParams(input);
    const sql = await this.db();
    const now = nowIso();
    await insertBulkRun(sql, {
      id: bulkId,
      tenantId: ctx.principal.tenantId,
      principalId: ctx.principal.id,
      operation: input.operation,
      mode: 'sync',
      state: 'running',
      selectionJson: selectionMeta(selection),
      paramsJson: JSON.stringify(
        this.bulkParamsJson(input, params, {
          bodyHash,
          deniedFileIds,
        }),
      ),
      idempotencyKey: input.idempotencyKey ?? null,
      createdAt: now,
      updatedAt: now,
    });
    await emitBulkStarted({
      sql,
      config: this.config,
      tenantId: ctx.principal.tenantId,
      actor: ctx.principal.id,
      bulkId,
      operation: input.operation,
      mode: 'sync',
      total: selection.fileIds.length,
    });
    const bulkCtx: RequestContext = { ...ctx, bulkId };
    const runStarted = Date.now();
    const syncPlan = {
      bulkId,
      operation: input.operation,
      fileIds: selection.fileIds,
      params,
      atomic: input.atomic === true,
      startedAt,
      deniedFileIds,
      ...(input.atomic === true
        ? {}
        : { deadlineAt: Date.now() + BULK_SYNC_TIME_BUDGET_MS }),
    };
    const runSync = async () =>
      this.tel.span(
        'filevora.bulk',
        {
          'filevora.bulk.operation': input.operation,
          'filevora.bulk.mode': 'sync',
          'filevora.count': selection.fileIds.length,
          'filevora.tenant.id': ctx.principal.tenantId,
        },
        async (span) => {
          const out =
            input.atomic === true
              ? await sql.transaction(() =>
                  runBulkSync(this, bulkCtx, syncPlan, this.config),
                )
              : await runBulkSync(this, bulkCtx, syncPlan, this.config);
          span.set({
            'filevora.outcome':
              out.failed > 0 && out.succeeded === 0 ? 'error' : 'success',
          });
          return out;
        },
      );
    let result: BulkResult;
    try {
      result = await runSync();
    } catch (error) {
      if (error instanceof BulkSyncDeadlineError) {
        const jobId = newBulkJobId();
        const partialItems = error.partial;
        const partialReport: BulkResult = {
          bulkId,
          operation: input.operation,
          mode: 'async',
          state: 'running',
          total: selection.fileIds.length,
          succeeded: partialItems.filter((row) => row.ok).length,
          failed: partialItems.filter((row) => !row.ok).length,
          skipped: partialItems.filter((row) => row.ok && row.changed === false)
            .length,
          items: partialItems,
          startedAt,
          finishedAt: undefined,
        };
        await sql.run(
          `UPDATE filevora_bulk_runs SET mode = ?, state = ?, report_json = ?, job_id = ?, updated_at = ? WHERE id = ?`,
          [
            'async',
            'pending',
            JSON.stringify(partialReport),
            jobId,
            nowIso(),
            bulkId,
          ],
        );
        const deniedList =
          deniedFileIds.size > 0 ? [...deniedFileIds] : undefined;
        await this.dispatchJob({
          id: jobId,
          fileId: bulkId,
          tenantId: ctx.principal.tenantId,
          type: BULK_JOB_TYPE,
          payload: {
            schemaVersion: 1,
            bulkId,
            principal: ctx.principal,
            ...(deniedList ? { deniedFileIds: deniedList } : {}),
          },
          maxAttempts: this.config.queue.maxAttempts,
          requestedBy: ctx.principal.id,
        });
        return { bulkId, jobId };
      }
      throw error;
    }
    recordBulkRunMetrics(this.tel, {
      operation: input.operation,
      mode: 'sync',
      outcome:
        result.failed > 0 && result.succeeded === 0 ? 'error' : 'success',
      items: selection.fileIds.length,
      durationSeconds: Math.max(0, Date.now() - runStarted) / 1000,
      tenantId: ctx.principal.tenantId,
    });
    await updateBulkRunReport(sql, bulkId, {
      state: bulkRunStateFromResult(result),
      reportJson: JSON.stringify(result),
      finishedAt: result.finishedAt ?? nowIso(),
    });
    await emitBulkCompleted({
      sql,
      config: this.config,
      tenantId: ctx.principal.tenantId,
      actor: ctx.principal.id,
      summary: bulkLifecycleSummary(result),
    });
    return result;
  }

  private bulkParamsJson(
    input: BulkInput,
    params: Record<string, unknown>,
    extras: {
      bodyHash: string;
      deniedFileIds?: ReadonlySet<string>;
    },
  ): Record<string, unknown> {
    return {
      ...params,
      ...(input.atomic === true ? { atomic: true } : {}),
      [BULK_BODY_HASH_KEY]: extras.bodyHash,
      ...(extras.deniedFileIds && extras.deniedFileIds.size > 0
        ? { _deniedFileIds: [...extras.deniedFileIds] }
        : {}),
    };
  }

  private async startBulkAsync(
    input: BulkInput,
    ctx: RequestContext,
    selection: Awaited<ReturnType<typeof resolveBulkSelection>>,
    deniedFileIds: ReadonlySet<string>,
    bodyHash: string,
  ): Promise<BulkJobRef> {
    const bulkId = createId('blk');
    const jobId = newBulkJobId();
    const params = parseBulkParams(input);
    const sql = await this.db();
    const now = nowIso();
    await insertBulkRun(sql, {
      id: bulkId,
      tenantId: ctx.principal.tenantId,
      principalId: ctx.principal.id,
      operation: input.operation,
      mode: 'async',
      state: 'pending',
      selectionJson: selectionMeta(selection),
      paramsJson: JSON.stringify(
        this.bulkParamsJson(input, params, { bodyHash, deniedFileIds }),
      ),
      idempotencyKey: input.idempotencyKey ?? null,
      createdAt: now,
      updatedAt: now,
    });
    await linkBulkRunJob(sql, bulkId, jobId);
    const deniedList = deniedFileIds.size > 0 ? [...deniedFileIds] : undefined;
    await this.dispatchJob({
      id: jobId,
      fileId: bulkId,
      tenantId: ctx.principal.tenantId,
      type: BULK_JOB_TYPE,
      payload: {
        schemaVersion: 1,
        bulkId,
        principal: ctx.principal,
        ...(deniedList ? { deniedFileIds: deniedList } : {}),
      },
      maxAttempts: this.config.queue.maxAttempts,
      requestedBy: ctx.principal.id,
    });
    return { bulkId, jobId };
  }

  private async runBatchFileOp(
    fileIds: string[],
    op: (fileId: string) => Promise<unknown>,
  ): Promise<BatchFileOpResult[]> {
    const ids = Array.isArray(fileIds) ? fileIds : [];
    const max = this.config.defaults.maxFilesPerBatch;
    if (ids.length > max) {
      throw fail('INVALID_CONFIG', {
        message: `At most ${max} file ids are allowed per batch (FILEVORA_MAX_FILES_PER_BATCH).`,
        context: { maxFilesPerBatch: max, received: ids.length },
      });
    }
    const results: BatchFileOpResult[] = [];
    for (const fileId of ids) {
      if (typeof fileId !== 'string' || !fileId) {
        results.push({
          fileId: String(fileId ?? ''),
          ok: false,
          errorCode: 'INVALID_CONFIG',
        });
        continue;
      }
      try {
        await op(fileId);
        results.push({ fileId, ok: true });
      } catch (error) {
        results.push({
          fileId,
          ok: false,
          errorCode: isFileSdkError(error)
            ? String(error.code)
            : 'INVALID_CONFIG',
        });
      }
    }
    return results;
  }

  async getDeliveryUrls(
    fileId: string,
    input: { expiresInSeconds?: number; baseUrl: string; proxy?: boolean },
    ctx: RequestContext,
  ): Promise<DeliveryResult> {
    return this.traced(
      ctx,
      'delivery.sign',
      () => ({ 'filevora.file.id': fileId }),
      () => this.mintDeliveryUrls(fileId, input, ctx),
    );
  }

  private async mintDeliveryUrls(
    fileId: string,
    input: { expiresInSeconds?: number; baseUrl: string; proxy?: boolean },
    ctx: RequestContext,
  ): Promise<DeliveryResult> {
    const record = await this.readFile(fileId, ctx);
    if (record.uploadState !== 'verified' || !record.checksum)
      throw fail('NOT_FOUND');
    await (
      await this.db()
    )
      .run(
        'UPDATE files SET last_accessed_at = ?, updated_at = ? WHERE id = ?',
        [nowIso(), nowIso(), record.id],
      )
      .catch(() => undefined);
    const ttl = input.expiresInSeconds ?? this.config.delivery.urlTtlSeconds;
    if (ttl < 30 || ttl > 86_400)
      throw fail('INVALID_CONFIG', {
        message: 'Delivery TTL is outside the allowed range.',
      });
    const row = await (
      await this.db()
    ).get<FileRow>('SELECT * FROM files WHERE id = ?', [record.id]);
    const salt = row?.url_salt ?? '';
    const visibility = row?.visibility === 'public' ? 'public' : 'private';
    const cacheKey = deliveryCacheKey({
      tenantId: record.tenantId,
      assetId: record.id,
      salt,
      audience: `${visibility}:${input.proxy ? 'proxy' : 'direct'}:${ttl}`,
    });
    const cacheable = record.processingState === 'ready';
    const cached = cacheable
      ? await readDeliveryCache<DeliveryResult>(cacheKey)
      : null;
    this.tel.setAttributes({ 'filevora.delivery.cache_hit': Boolean(cached) });
    if (cached) return cached;
    const exp = Math.floor(Date.now() / 1000) + ttl;
    const base = input.baseUrl.replace(/\/$/, '');
    const signed = (version: string) =>
      `${base}${this.contentPath(record.id, version, salt, exp)}`;
    let originalUrl =
      visibility === 'public'
        ? `${base}${plainDeliveryPath(record.id, '_original')}`
        : signed('original');
    if (!input.proxy && visibility === 'private') {
      const storage = await this.s3();
      if (row?.original_object_key && storage.signDownload) {
        // S3 cannot revoke an already-issued presigned URL before TTL expiry.
        // Trash rotates url_salt + drops the delivery cache for HMAC/proxy/public;
        // hosts that need instant revocation should mint with proxy: true.
        const presigned = await storage.signDownload({
          key: row.original_object_key,
          expiresInSeconds: ttl,
          contentType: record.detectedMime ?? record.declaredMime,
          fileName: record.originalName,
        });
        originalUrl = presigned.url;
      }
    }
    const variants: DeliveryResult['variants'] = {};
    for (const variant of await loadVariants(await this.db(), record.id)) {
      if (variant.status !== 'ready') continue;
      if (variant.name === 'hls' && variant.hls) {
        // The package is served under its own token route; relative playlist
        // URIs resolve below the master URL. Longer TTL: the token sits in
        // every segment URL during playback.
        const hlsExp =
          Math.floor(Date.now() / 1000) +
          (input.expiresInSeconds ?? this.config.hls.urlTtlSeconds);
        variants[variant.name] = {
          url: hlsMasterUrl({
            baseUrl: base,
            secret: this.signingKeys()[0] ?? '',
            fileId: record.id,
            packageId: variant.hls.packageId,
            salt,
            visibility,
            exp: hlsExp,
          }),
          expiresAt: new Date(hlsExp * 1000).toISOString(),
          mimeType: variant.mimeType,
          bytes: variant.bytes,
          variantId: variant.id,
          ...(variant.width ? { width: variant.width } : {}),
          ...(variant.height ? { height: variant.height } : {}),
          hls: variant.hls,
        };
        continue;
      }
      variants[variant.name] = {
        url:
          visibility === 'public'
            ? `${base}${plainDeliveryPath(record.id, variant.name)}`
            : signed(variant.name),
        expiresAt: new Date(exp * 1000).toISOString(),
        mimeType: variant.mimeType,
        bytes: variant.bytes,
        variantId: variant.id,
        ...(variant.width ? { width: variant.width } : {}),
        ...(variant.height ? { height: variant.height } : {}),
      };
    }
    const original = {
      url: originalUrl,
      expiresAt: new Date(exp * 1000).toISOString(),
      mimeType: record.detectedMime ?? record.declaredMime,
      bytes: row?.bytes ?? record.bytes,
    };
    const versions = {
      _original: original,
      ...variants,
    };
    const info = toAssetInfo(record, { detailed: true, originalUrl });
    for (const [name, version] of Object.entries(info.versions)) {
      if (name !== '_original' && version.status !== 'ready') {
        delete info.versions[name];
      }
    }
    for (const [name, target] of Object.entries(versions)) {
      const version = info.versions[name];
      if (version) version.url = target.url;
    }
    const result = {
      id: record.id,
      fileId: record.id,
      status: record.processingState,
      original,
      variants,
      versions,
      info,
    };
    if (cacheable)
      await writeDeliveryCache(cacheKey, result, Math.min(ttl, 300));
    return result;
  }

  async openOriginal(
    token: string,
    range?: { start: number; end?: number },
    ip?: string,
  ): Promise<OpenedContent> {
    // Telemetry (ADR 0037): one `filevora.delivery.serve` span, the HTTP
    // handler's when it is active. Never the token, IP, or filename.
    const tel = this.tel;
    if (!tel.active) return this.readOriginal(token, range, ip, NOOP_SPAN);
    return tel.serveSpan('content', {}, async (span) => {
      const opened = await this.readOriginal(token, range, ip, span);
      if (span.recording) span.set(servedBytes(opened, range));
      return opened;
    });
  }

  private async readOriginal(
    token: string,
    range: { start: number; end?: number } | undefined,
    ip: string | undefined,
    span: TelemetrySpan,
  ): Promise<OpenedContent> {
    const claims = verifyDeliveryToken(token, this.signingKeys());
    if (span.recording) {
      span.set({
        'filevora.file.id': claims.fileId,
        'filevora.delivery.kind':
          claims.disposition === 'inline' ? 'proxy' : 'content',
      });
    }
    if (claims.ip && claims.ip !== ip) {
      throw fail('DELIVERY_IP_DENIED', {
        message: `This URL is bound to ${claims.ip}.`,
      });
    }
    const text = await this.openTextContent(claims);
    if (text) return text;
    const opened = await this.readDeliveredObject(
      claims.fileId,
      claims.version,
      claims.salt,
    );
    const storage = await this.driver();
    if (range) {
      const start = range.start;
      const end = range.end ?? opened.total - 1;
      this.assertRange(start, end, opened.total);
      const body = await storage.getObjectRange(opened.objectKey, start, end);
      return {
        ...opened,
        body,
        start,
        end,
        fileName: claims.download ?? opened.fileName,
        disposition: claims.disposition ?? 'attachment',
      };
    }
    const stream = await storage.getObject(opened.objectKey);
    return {
      ...opened,
      body: stream,
      start: 0,
      end: opened.total - 1,
      fileName: claims.download ?? opened.fileName,
      disposition: claims.disposition ?? 'attachment',
    };
  }

  async openPublic(
    assetId: string,
    version: string,
    range?: { start: number; end?: number },
  ): Promise<OpenedContent> {
    const tel = this.tel;
    if (!tel.active) return this.readPublic(assetId, version, range);
    return tel.serveSpan(
      'public',
      () => ({ 'filevora.file.id': assetId }),
      async (span) => {
        const opened = await this.readPublic(assetId, version, range);
        if (span.recording) span.set(servedBytes(opened, range));
        return opened;
      },
    );
  }

  private async readPublic(
    assetId: string,
    version: string,
    range: { start: number; end?: number } | undefined,
  ): Promise<OpenedContent> {
    const sql = await this.db();
    const row = await sql.get<FileRow>(
      `SELECT * FROM files WHERE id = ? AND ${LIVE_FILE_PREDICATE}`,
      [assetId],
    );
    if (!row || row.visibility !== 'public') {
      throw fail('DELIVERY_PRIVATE', {
        message: 'A missing or private asset is not served from /public.',
      });
    }
    const opened = await this.readDeliveredObject(
      assetId,
      versionTokenName(version),
      row.url_salt ?? '',
      true,
    );
    const storage = await this.driver();
    if (range) {
      const start = range.start;
      const end = range.end ?? opened.total - 1;
      this.assertRange(start, end, opened.total);
      const body = await storage.getObjectRange(opened.objectKey, start, end);
      return { ...opened, body, start, end };
    }
    const stream = await storage.getObject(opened.objectKey);
    return { ...opened, body: stream, start: 0, end: opened.total - 1 };
  }

  /**
   * @experimental HLS output (ADR 0030). One object of a private HLS package,
   * for `GET /content/hls/{token}/{subPath}`. The token names the file and
   * package; the tenant comes from the file row. Salt, visibility, or package
   * changes since signing give `DELIVERY_REVOKED`. Only `master.m3u8` updates
   * `last_accessed_at`.
   */
  async openHlsPrivate(
    token: string,
    subPath: string,
    range?: { start: number; end?: number },
  ): Promise<HlsDeliveryResult> {
    const tel = this.tel;
    if (!tel.active) {
      return this.openHlsByToken(token, subPath, range, NOOP_SPAN);
    }
    if (quietSegment(tel, subPath)) {
      return tel.suppressed(() =>
        this.openHlsByToken(token, subPath, range, NOOP_SPAN),
      );
    }
    return this.serveHlsTraced(tel, subPath, range, null, (span) =>
      this.openHlsByToken(token, subPath, range, span),
    );
  }

  private async openHlsByToken(
    token: string,
    subPath: string,
    range: { start: number; end?: number } | undefined,
    span: TelemetrySpan,
  ): Promise<HlsDeliveryResult> {
    assertHlsSubPath(subPath);
    const claims = verifyHlsToken(token, this.signingKeys());
    if (span.recording) span.set({ 'filevora.file.id': claims.fileId });
    const target = await loadHlsTarget(await this.db(), claims.fileId);
    if (!target) throw fail('DELIVERY_NOT_FOUND');
    if (
      target.salt !== claims.salt ||
      target.visibility !== claims.visibility
    ) {
      throw fail('DELIVERY_REVOKED');
    }
    if (!target.packageId) throw fail('DELIVERY_NOT_FOUND');
    if (target.packageId !== claims.packageId) {
      throw fail('DELIVERY_REVOKED', {
        message: 'The HLS package was replaced. Request a new URL.',
      });
    }
    return this.serveHls(
      { ...target, packageId: target.packageId },
      subPath,
      range,
      'private',
    );
  }

  /**
   * @experimental HLS output (ADR 0030). One object of a public file's current
   * HLS package, for `GET /public/{fileId}/hls/{subPath}`. Private or missing
   * files give `DELIVERY_PRIVATE`, like `/public/{fileId}/{version}`.
   */
  async openHlsPublic(
    fileId: string,
    subPath: string,
    range?: { start: number; end?: number },
  ): Promise<HlsDeliveryResult> {
    const tel = this.tel;
    if (!tel.active) return this.openHlsByFile(fileId, subPath, range);
    if (quietSegment(tel, subPath)) {
      return tel.suppressed(() => this.openHlsByFile(fileId, subPath, range));
    }
    return this.serveHlsTraced(tel, subPath, range, fileId, () =>
      this.openHlsByFile(fileId, subPath, range),
    );
  }

  /**
   * `filevora.delivery.serve` span for one HLS object (D14): playlists always,
   * segments and init files only with `telemetry.segmentSpans` (otherwise the
   * callers run them suppressed through `quietSegment`, no span and no child
   * spans). Applies to direct SDK calls as well as the HTTP routes.
   */
  private serveHlsTraced(
    tel: Telemetry,
    subPath: unknown,
    range: { start: number; end?: number } | undefined,
    fileId: string | null,
    run: (span: TelemetrySpan) => Promise<HlsDeliveryResult>,
  ): Promise<HlsDeliveryResult> {
    const playlist = typeof subPath === 'string' && isPlaylist(subPath);
    return tel.serveSpan(
      playlist ? 'hls_playlist' : 'hls_segment',
      () => ({ 'filevora.file.id': fileId }),
      async (span) => {
        const result = await run(span);
        if (span.recording && result.kind === 'body') {
          span.set({
            'filevora.delivery.range': Boolean(range) && !playlist,
            'filevora.bytes': result.contentLength,
          });
        }
        return result;
      },
    );
  }

  private async openHlsByFile(
    fileId: string,
    subPath: string,
    range: { start: number; end?: number } | undefined,
  ): Promise<HlsDeliveryResult> {
    assertHlsSubPath(subPath);
    const target = await loadHlsTarget(await this.db(), fileId);
    if (!target || target.visibility !== 'public') {
      throw fail('DELIVERY_PRIVATE', {
        message: 'A missing or private asset is not served from /public.',
      });
    }
    if (!target.packageId) throw fail('DELIVERY_NOT_FOUND');
    return this.serveHls(
      { ...target, packageId: target.packageId },
      subPath,
      range,
      'public',
    );
  }

  /**
   * @experimental HLS output (ADR 0030). Master playlist URL of the file's
   * current HLS package. Private files get a package-scoped token in the path
   * that lasts `expiresIn` seconds (default `hls.urlTtlSeconds`, 30..86400);
   * public files get the `/public/{fileId}/hls/master.m3u8` path. Does not
   * update `last_accessed_at` (the master fetch does).
   */
  async getHlsUrl(
    fileId: string,
    options: { expiresIn?: number; baseUrl?: string } = {},
    ctx: RequestContext,
  ): Promise<HlsUrlResult> {
    return this.traced(
      ctx,
      'delivery.sign',
      () => ({
        'filevora.file.id': fileId,
        'filevora.delivery.kind': 'hls_playlist',
      }),
      () => this.signHlsUrl(fileId, options, ctx),
    );
  }

  private async signHlsUrl(
    fileId: string,
    options: { expiresIn?: number; baseUrl?: string },
    ctx: RequestContext,
  ): Promise<HlsUrlResult> {
    const record = await this.readFile(fileId, ctx);
    const target = await loadHlsTarget(await this.db(), record.id);
    if (!target?.packageId) throw fail('NOT_FOUND', { message: NO_HLS });
    const ttl = options.expiresIn ?? this.config.hls.urlTtlSeconds;
    if (!Number.isInteger(ttl) || ttl < 30 || ttl > 86_400) {
      throw fail('INVALID_CONFIG', {
        message: 'Delivery TTL is outside the allowed range.',
      });
    }
    const exp = Math.floor(Date.now() / 1000) + ttl;
    const url = hlsMasterUrl({
      baseUrl:
        options.baseUrl ?? this.config.publicBaseUrl ?? 'http://localhost',
      secret: this.signingKeys()[0] ?? '',
      fileId: record.id,
      packageId: target.packageId,
      salt: target.salt,
      visibility: target.visibility,
      exp,
    });
    return {
      fileId: record.id,
      url,
      expiresAt:
        target.visibility === 'public'
          ? null
          : new Date(exp * 1000).toISOString(),
      packageId: target.packageId,
    };
  }

  /** @experimental HLS output (ADR 0030). Package metadata, without URLs or keys. */
  async getHlsInfo(fileId: string, ctx: RequestContext): Promise<HlsInfo> {
    return this.traced(
      ctx,
      'file.read',
      () => ({ 'filevora.file.id': fileId }),
      () => this.readHlsInfo(fileId, ctx),
    );
  }

  private async readHlsInfo(
    fileId: string,
    ctx: RequestContext,
  ): Promise<HlsInfo> {
    const record = await this.readFile(fileId, ctx);
    const sql = await this.db();
    const row = await sql.get<{
      bytes: number;
      duration_ms: number | null;
      created_at: string;
      metadata_json: string | null;
    }>(
      `SELECT bytes, duration_ms, created_at, ${await versionMetadataSelect(sql)} FROM variants
       WHERE file_id = ? AND name = 'hls' AND status = 'ready'`,
      [record.id],
    );
    const details = row ? hlsVersionDetails(row.metadata_json) : null;
    if (!row || !details) throw fail('NOT_FOUND', { message: NO_HLS });
    return {
      fileId: record.id,
      ...details,
      bytes: row.bytes,
      segmentCount: readHlsMetadata(row.metadata_json)?.segmentCount ?? 0,
      durationMs: row.duration_ms ?? null,
      createdAt: row.created_at,
    };
  }

  private async serveHls(
    target: HlsTarget & { packageId: string },
    subPath: string,
    range: { start: number; end?: number } | undefined,
    scope: 'private' | 'public',
  ): Promise<HlsDeliveryResult> {
    const result = await openHlsObject({
      storage: await this.driver(),
      target,
      subPath,
      ...(range ? { range } : {}),
      scope,
      segmentDelivery: this.config.hls.segmentDelivery,
      segmentUrlTtlSeconds: this.config.hls.segmentUrlTtlSeconds,
    });
    // One write per playback session, not per segment.
    if (subPath === 'master.m3u8') await this.touchAccess(target.fileId);
    return result;
  }

  async signUrl(
    assetId: string,
    options: {
      version?: string;
      expiresIn?: number;
      download?: string;
      ip?: string;
      baseUrl?: string;
      disposition?: 'inline' | 'attachment';
    },
    ctx: RequestContext,
  ): Promise<{ url: string; expiresAt: string }> {
    // `download` (a filename) and `ip` go into the token, never into telemetry.
    return this.traced(
      ctx,
      'delivery.sign',
      () => ({ 'filevora.file.id': assetId }),
      () => this.signContentUrl(assetId, options, ctx),
    );
  }

  private async signContentUrl(
    assetId: string,
    options: Parameters<FileService['signUrl']>[1],
    ctx: RequestContext,
  ): Promise<{ url: string; expiresAt: string }> {
    await this.readFile(assetId, ctx);
    const row = await (
      await this.db()
    ).get<FileRow>('SELECT * FROM files WHERE id = ?', [assetId]);
    if (!row) throw fail('DELIVERY_NOT_FOUND');
    const ttl = options.expiresIn ?? this.config.delivery.urlTtlSeconds;
    if (ttl < 30 || ttl > 86_400) {
      throw fail('INVALID_CONFIG', {
        message: 'Delivery TTL is outside the allowed range.',
      });
    }
    const exp = Math.floor(Date.now() / 1000) + ttl;
    const pathName = this.contentPath(
      assetId,
      versionTokenName(options.version ?? '_original'),
      row.url_salt ?? '',
      exp,
      options.download,
      options.ip,
      options.disposition,
    );
    await this.touchAccess(assetId);
    const base = (
      options.baseUrl ??
      this.config.publicBaseUrl ??
      'http://localhost'
    ).replace(/\/$/, '');
    return {
      url: `${base}${pathName}`,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  async patchAttrs(
    assetId: string,
    attrs: Record<string, string>,
    ctx: RequestContext,
    mode: 'merge' | 'replace' = 'merge',
  ): Promise<FileRecord> {
    // Attribute keys and values are never telemetry attributes.
    return this.traced(
      ctx,
      'file.visibility',
      () => ({ 'filevora.file.id': assetId }),
      () => this.storeAttrs(assetId, attrs, ctx, mode),
    );
  }

  private async storeAttrs(
    assetId: string,
    attrs: Record<string, string>,
    ctx: RequestContext,
    mode: 'merge' | 'replace',
  ): Promise<FileRecord> {
    await this.readFile(assetId, ctx);
    const sql = await this.db();
    const row = await sql.get<FileRow>(
      'SELECT metadata_json FROM files WHERE id = ?',
      [assetId],
    );
    const current = safeMeta(row?.metadata_json);
    const incoming = hostMetadataRecord(attrs);
    const next: Record<string, string> = {};
    for (const [key, value] of Object.entries(current)) {
      if (key.startsWith('filevora')) next[key] = value;
      else if (mode === 'merge') next[key] = value;
    }
    Object.assign(next, incoming);
    metadataObject(publicAttrs(next));
    await sql.run(
      'UPDATE files SET metadata_json = ?, updated_at = ? WHERE id = ?',
      [JSON.stringify(next), nowIso(), assetId],
    );
    return this.readFile(assetId, ctx);
  }

  async replaceTags(
    assetId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    return this.tagsOperation(assetId, ctx, () =>
      this.storeReplacedTags(assetId, tags, ctx),
    );
  }

  /** `file.visibility` span for the tag, favorite, and library-hidden writes. Never tag values. */
  private tagsOperation(
    assetId: string,
    ctx: RequestContext,
    fn: () => Promise<FileRecord>,
  ): Promise<FileRecord> {
    return this.traced(
      ctx,
      'file.visibility',
      () => ({ 'filevora.file.id': assetId }),
      fn,
    );
  }

  private async storeReplacedTags(
    assetId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    await this.readFile(assetId, ctx);
    const normalized = normaliseManualTags(tags);
    const sql = await this.db();
    await sql.transaction(async () => {
      await sql.run(
        `DELETE FROM filevora_asset_tags WHERE asset_id = ? AND origin = 'manual'`,
        [assetId],
      );
      for (const tag of normalized) {
        await sql.run(
          `INSERT INTO filevora_asset_tags (asset_id, tag, category, origin) VALUES (?, ?, ?, 'manual')`,
          [assetId, tag.tag, tag.category],
        );
      }
    });
    return this.readFile(assetId, ctx);
  }

  async addTags(
    assetId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    return this.tagsOperation(assetId, ctx, () =>
      this.storeAddedTags(assetId, tags, ctx),
    );
  }

  private async storeAddedTags(
    assetId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    await this.readFile(assetId, ctx);
    const sql = await this.db();
    for (const tag of normaliseManualTags(tags)) {
      await sql
        .run(
          `INSERT INTO filevora_asset_tags (asset_id, tag, category, origin) VALUES (?, ?, ?, 'manual')`,
          [assetId, tag.tag, tag.category],
        )
        .catch(async () => {
          await sql.run(
            `UPDATE filevora_asset_tags SET origin = 'manual' WHERE asset_id = ? AND category = ? AND tag = ?`,
            [assetId, tag.category, tag.tag],
          );
        });
    }
    return this.readFile(assetId, ctx);
  }

  async removeTags(
    assetId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    return this.tagsOperation(assetId, ctx, () =>
      this.storeRemovedTags(assetId, tags, ctx),
    );
  }

  private async storeRemovedTags(
    assetId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    await this.readFile(assetId, ctx);
    const sql = await this.db();
    for (const tag of normaliseManualTags(tags)) {
      await sql.run(
        `DELETE FROM filevora_asset_tags WHERE asset_id = ? AND category = ? AND tag = ? AND origin = 'manual'`,
        [assetId, tag.category, tag.tag],
      );
    }
    return this.readFile(assetId, ctx);
  }

  async setFavorite(
    assetId: string,
    favorite: boolean,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    return this.tagsOperation(assetId, ctx, () =>
      this.storeFavorite(assetId, favorite, ctx),
    );
  }

  private async storeFavorite(
    assetId: string,
    favorite: boolean,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    await this.readFile(assetId, ctx);
    const sql = await this.db();
    if (favorite) {
      await sql
        .run(
          `INSERT INTO filevora_asset_favorites (tenant_id, principal_id, asset_id, created_at) VALUES (?, ?, ?, ?)`,
          [ctx.principal.tenantId, ctx.principal.id, assetId, nowIso()],
        )
        .catch(() => undefined);
    } else {
      await sql.run(
        `DELETE FROM filevora_asset_favorites WHERE tenant_id = ? AND principal_id = ? AND asset_id = ?`,
        [ctx.principal.tenantId, ctx.principal.id, assetId],
      );
    }
    return this.readFile(assetId, ctx);
  }

  async setLibraryHidden(
    assetId: string,
    hidden: boolean,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    return this.tagsOperation(assetId, ctx, () =>
      this.storeLibraryHidden(assetId, hidden, ctx),
    );
  }

  private async storeLibraryHidden(
    assetId: string,
    hidden: boolean,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    await this.readFile(assetId, ctx);
    await (
      await this.db()
    ).run('UPDATE files SET library_hidden = ?, updated_at = ? WHERE id = ?', [
      hidden ? 1 : 0,
      nowIso(),
      assetId,
    ]);
    return this.readFile(assetId, ctx);
  }

  async createTextFile(
    input: {
      text: string;
      name?: string;
      visibility?: Visibility;
      metadata?: Record<string, string>;
      attrs?: Record<string, string>;
      onDuplicate?: DedupMode;
      parentId?: string | null;
    },
    ctx: RequestContext,
  ): Promise<FileRecord> {
    // Only the UTF-8 length is recorded, never the text or the name.
    return this.traced(
      ctx,
      'file.import',
      () => ({
        'filevora.upload.mode': 'text',
        'filevora.bytes':
          typeof input?.text === 'string'
            ? Buffer.byteLength(input.text, 'utf8')
            : undefined,
      }),
      () =>
        this.meteredUpload(ctx, () => this.storeTextFile(input, ctx), {
          mode: 'text',
          startedAt: Date.now(),
        }),
    );
  }

  private async storeTextFile(
    input: Parameters<FileService['createTextFile']>[0],
    ctx: RequestContext,
  ): Promise<FileRecord> {
    if (typeof input.text !== 'string' || input.text.length === 0) {
      throw fail('INVALID_CONFIG', { message: 'text is required.' });
    }
    if (input.text.length > 200_000) {
      throw fail('INVALID_CONFIG', {
        message: 'text is longer than 200000 characters.',
      });
    }
    const visibility = this.resolveVisibility(input.visibility);
    const now = nowIso();
    const fileId = createId('file');
    this.tel.setAttributes({ 'filevora.file.id': fileId });
    const filename = sanitizeFilename(
      typeof input.name === 'string' && input.name.trim().length > 0
        ? input.name
        : 'note.txt',
    );
    const displayName = storedDisplayName(input.name, filename, fileId);
    const encoded = new TextEncoder().encode(input.text);
    const textBytes = encoded.byteLength;
    const checksum = sha256(encoded);
    const reservedOwner = this.quotaOwnerId(ctx);
    const sql = await this.db();
    const skipQuota = await this.shouldSkipQuotaForReturnExisting(ctx, sql, {
      fileId,
      ownerId: reservedOwner,
      checksum,
      bytes: textBytes,
      detectedMime: 'text/plain',
      onDuplicate: input.onDuplicate,
    });
    await sql.transaction(async () => {
      const parentId = await this.parentForNewFile(sql, ctx, input.parentId);
      if (!skipQuota) {
        await this.assertQuota(ctx, textBytes, {
          sql,
          ownerId: reservedOwner,
          mode: 'text',
        });
      }
      await sql.run(
        `INSERT INTO files (
          id, tenant_id, owner_id, original_name, display_name, parent_id, declared_mime, detected_mime, bytes, checksum,
          original_object_key, visibility, upload_state, processing_state, preset, metadata_json,
          pinned, created_at, updated_at, deleted_at, text_content
        ) VALUES (?, ?, ?, ?, ?, ?, 'text/plain', 'text/plain', ?, ?, NULL, ?, 'verified', 'ready', NULL, ?, 0, ?, ?, NULL, ?)`,
        [
          fileId,
          ctx.principal.tenantId,
          reservedOwner,
          filename,
          displayName,
          parentId,
          textBytes,
          checksum,
          visibility,
          JSON.stringify({
            ...hostMetadataRecord(input.attrs ?? input.metadata),
            filevoraKind: 'text',
            ...(input.onDuplicate
              ? { filevoraOnDuplicate: input.onDuplicate }
              : {}),
          }),
          now,
          now,
          input.text,
        ],
      );
      await sql.run('UPDATE files SET url_salt = ? WHERE id = ?', [
        this.freshSalt(),
        fileId,
      ]);
    });
    const deduped = await this.runDedupIfConfigured(
      {
        fileId,
        checksum,
        bytes: textBytes,
        detectedMime: 'text/plain',
        tempObjectKey: null,
        onDuplicate: input.onDuplicate,
        isText: true,
        textContent: input.text,
      },
      ctx,
    );
    await this.bumpUsageCache(ctx.principal.tenantId);
    if (deduped) return deduped;
    return this.readFile(fileId, ctx);
  }

  /** Always an HMAC URL on this service, never an S3 presign. */
  async signProxyUrl(
    assetId: string,
    options: { version?: string; expiresIn?: number; baseUrl?: string } = {},
    ctx: RequestContext,
  ): Promise<{ url: string; expiresAt: string }> {
    return this.traced(
      ctx,
      'delivery.sign',
      () => ({
        'filevora.file.id': assetId,
        'filevora.delivery.kind': 'proxy',
      }),
      () =>
        this.signContentUrl(
          assetId,
          { ...options, disposition: 'inline' },
          ctx,
        ),
    );
  }

  async mintDownloadTicket(
    assetId: string,
    options: {
      version?: string;
      filename?: string;
      expiresIn?: number;
      baseUrl?: string;
    } = {},
    ctx: RequestContext,
  ): Promise<{ url: string; expiresAt: string }> {
    // The `filename` option goes into the token claims only.
    return this.traced(
      ctx,
      'delivery.sign',
      () => ({
        'filevora.file.id': assetId,
        'filevora.delivery.kind': 'content',
      }),
      () => this.signDownloadTicket(assetId, options, ctx),
    );
  }

  private async signDownloadTicket(
    assetId: string,
    options: NonNullable<Parameters<FileService['mintDownloadTicket']>[1]>,
    ctx: RequestContext,
  ): Promise<{ url: string; expiresAt: string }> {
    const record = await this.readFile(assetId, ctx);
    const ttl = options.expiresIn ?? 120;
    if (ttl < 30 || ttl > 600) {
      throw fail('INVALID_CONFIG', {
        message: 'Download tickets last between 30 and 600 seconds.',
      });
    }
    return this.signContentUrl(
      assetId,
      {
        version: options.version,
        expiresIn: ttl,
        download: options.filename ?? record.originalName,
        baseUrl: options.baseUrl,
        disposition: 'attachment',
      },
      ctx,
    );
  }

  async setVisibility(
    assetId: string,
    visibility: Visibility,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    // The visibility value is not a telemetry attribute.
    return this.traced(
      ctx,
      'file.visibility',
      () => ({ 'filevora.file.id': assetId }),
      () => this.storeVisibility(assetId, visibility, ctx),
    );
  }

  private async storeVisibility(
    assetId: string,
    visibility: Visibility,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    if (visibility !== 'public' && visibility !== 'private') {
      throw fail('INVALID_CONFIG', {
        message: 'visibility must be public or private.',
      });
    }
    await this.readFile(assetId, ctx);
    const next = this.resolveVisibility(visibility);
    await (
      await this.db()
    ).run('UPDATE files SET visibility = ?, updated_at = ? WHERE id = ?', [
      next,
      nowIso(),
      assetId,
    ]);
    await invalidateDeliveryCache(ctx.principal.tenantId, assetId);
    return this.readFile(assetId, ctx);
  }

  async revokeUrls(
    assetId: string,
    ctx: RequestContext,
  ): Promise<{ fileId: string; revoked: true }> {
    return this.traced(
      ctx,
      'delivery.revoke',
      () => ({ 'filevora.file.id': assetId }),
      () => this.rotateUrlSalt(assetId, ctx),
    );
  }

  private async rotateUrlSalt(
    assetId: string,
    ctx: RequestContext,
  ): Promise<{ fileId: string; revoked: true }> {
    await this.readFile(assetId, ctx);
    await (
      await this.db()
    ).run('UPDATE files SET url_salt = ?, updated_at = ? WHERE id = ?', [
      this.freshSalt(),
      nowIso(),
      assetId,
    ]);
    await invalidateDeliveryCache(ctx.principal.tenantId, assetId);
    return { fileId: assetId, revoked: true };
  }

  private contentPath(
    assetId: string,
    version: string,
    salt: string,
    exp: number,
    download?: string,
    ip?: string,
    disposition?: 'inline' | 'attachment',
  ): string {
    const token = signDeliveryToken(this.signingKeys()[0] ?? '', {
      fileId: assetId,
      version: versionTokenName(version),
      exp,
      salt,
      ...(download ? { download } : {}),
      ...(ip ? { ip } : {}),
      ...(disposition ? { disposition } : {}),
    });
    return `/content/${token}`;
  }

  private async touchAccess(assetId: string): Promise<void> {
    await (
      await this.db()
    )
      .run(
        'UPDATE files SET last_accessed_at = ?, updated_at = ? WHERE id = ?',
        [nowIso(), nowIso(), assetId],
      )
      .catch(() => undefined);
  }

  private assertRange(start: number, end: number, total: number): void {
    if (start < 0 || start >= total || end < start || end >= total) {
      throw fail('INVALID_CONFIG', {
        message: 'The requested byte range is outside the object.',
      });
    }
  }

  private async openTextContent(
    claims: ReturnType<typeof verifyDeliveryToken>,
  ): Promise<OpenedContent | null> {
    if (claims.version !== 'original' && claims.version !== '_original') {
      return null;
    }
    const row = await (
      await this.db()
    ).get<FileRow>(
      `SELECT * FROM files WHERE id = ? AND ${LIVE_FILE_PREDICATE}`,
      [claims.fileId],
    );
    if (!row?.text_content) return null;
    if ((row.url_salt ?? '') !== claims.salt) throw fail('DELIVERY_REVOKED');
    const body = new TextEncoder().encode(row.text_content);
    return {
      record: await mapFile(await this.db(), row),
      body,
      start: 0,
      end: Math.max(0, body.byteLength - 1),
      total: body.byteLength,
      contentType: 'text/plain; charset=utf-8',
      fileName: claims.download ?? safeDownloadName(row.original_name),
      disposition: claims.disposition ?? 'attachment',
    };
  }

  private async readDeliveredObject(
    assetId: string,
    version: string,
    salt: string,
    skipSalt = false,
  ): Promise<{
    record: FileRecord;
    objectKey: string;
    total: number;
    contentType: string;
    fileName: string;
  }> {
    const sql = await this.db();
    const row = await sql.get<FileRow>(
      `SELECT * FROM files WHERE id = ? AND ${LIVE_FILE_PREDICATE}`,
      [assetId],
    );
    if (!row?.original_object_key) throw fail('DELIVERY_NOT_FOUND');
    if (!skipSalt && (row.url_salt ?? '') !== salt) {
      throw fail('DELIVERY_REVOKED');
    }
    let objectKey = row.original_object_key;
    let total = row.bytes;
    let contentType = row.detected_mime ?? row.declared_mime;
    if (version !== 'original' && version !== '_original') {
      const variant =
        (await sql.get<{
          storage_key: string;
          bytes: number;
          mime: string;
          name: string;
        }>(
          `SELECT storage_key, bytes, mime, name FROM variants WHERE file_id = ? AND name = ? AND status = 'ready'`,
          [assetId, version],
        )) ??
        (await sql.get<{
          storage_key: string;
          bytes: number;
          mime: string;
          name: string;
        }>(
          `SELECT storage_key, bytes, mime, name FROM variants WHERE id = ? AND file_id = ? AND status = 'ready'`,
          [version, assetId],
        ));
      if (!variant) throw fail('DELIVERY_NOT_FOUND');
      if (variant.name === 'hls' && variant.mime === HLS_MIME) {
        // A lone master playlist is useless without its package route. The
        // HTTP adapter turns `hlsPackage` into a redirect for `/public/{id}/hls`.
        throw fail('DELIVERY_NOT_FOUND', {
          message: 'Use files.getHlsUrl() or versions.hls.url for HLS.',
          context: { hlsPackage: true },
        });
      }
      if (!variant.storage_key) throw fail('DELIVERY_NOT_FOUND');
      objectKey = variant.storage_key;
      total = variant.bytes;
      contentType = variant.mime;
    }
    await this.touchAccess(assetId);
    return {
      record: await mapFile(sql, row),
      objectKey,
      total,
      contentType,
      fileName: safeDownloadName(row.original_name),
    };
  }

  private async requireSession(
    id: string,
    principal: Principal,
  ): Promise<SessionRow> {
    const row = await (
      await this.db()
    ).get<SessionRow>(
      'SELECT * FROM upload_sessions WHERE id = ? AND tenant_id = ? AND owner_id = ?',
      [id, principal.tenantId, principal.id],
    );
    if (!row) throw fail('NOT_FOUND');
    return row;
  }

  private async assertSessionOpen(session: SessionRow): Promise<void> {
    if (session.status === 'aborted' || session.status === 'expired')
      throw fail('UPLOAD_EXPIRED');
    if (Date.parse(session.expires_at) <= Date.now()) {
      await (
        await this.db()
      ).run('UPDATE upload_sessions SET status = ? WHERE id = ?', [
        'expired',
        session.id,
      ]);
      throw fail('UPLOAD_EXPIRED');
    }
  }

  private resolvedQuota(ctx: RequestContext): ResolvedQuota {
    return resolveQuota(ctx.policy, this.config.defaults.tenantQuotaBytes);
  }

  /** Invalidate Redis usage reports for a tenant after counted-byte mutations. */
  private async bumpUsageCache(tenantId: string): Promise<void> {
    await invalidateUsageCache(tenantId, queueScope(this.config));
  }

  private quotaOwnerId(ctx: RequestContext, explicit?: string): string {
    return explicit || ctx.ownerId || ctx.policy?.ownerId || ctx.principal.id;
  }

  /**
   * Enforce quota. Call inside the same transaction that reserves or raises
   * counted bytes. Postgres and MySQL also take a tenant lock for that
   * transaction so a second connection cannot pass the same check.
   * SQLite still has a small multi-process overshoot window under file-lock delays.
   */
  private async assertQuota(
    ctx: RequestContext,
    incoming: number,
    opts: {
      excludeFileId?: string;
      ownerId?: string;
      sql?: Sql;
      /** `filevora.upload.mode` of a rejection (telemetry only). */
      mode?: QuotaMetricMode;
    } = {},
  ): Promise<void> {
    const sql = opts.sql ?? (await this.db());
    const resolved = this.resolvedQuota(ctx);
    try {
      await assertQuotaLimits(sql, resolved, {
        tenantId: ctx.principal.tenantId,
        ownerId: this.quotaOwnerId(ctx, opts.ownerId),
        incomingBytes: incoming,
        ...(opts.excludeFileId ? { excludeFileId: opts.excludeFileId } : {}),
      });
    } catch (error) {
      // Counted, then rethrown unchanged (same code, context, and body).
      const tel = this.tel;
      if (tel.metering) {
        const source = quotaRejectionSource(error, resolved);
        if (source) {
          tel.count('filevora.quota.rejections', 1, {
            'filevora.upload.mode': opts.mode,
            'filevora.quota.source': source,
            'filevora.tenant.id': ctx.principal.tenantId,
          });
        }
      }
      throw error;
    }
  }

  private async shouldSkipQuotaForReturnExisting(
    ctx: RequestContext,
    sql: Sql,
    input: {
      fileId: string;
      ownerId: string;
      checksum: string;
      bytes: number;
      detectedMime: string;
      onDuplicate?: DedupMode;
    },
  ): Promise<boolean> {
    return willSkipQuotaForReturnExistingDedup(
      sql,
      this.config,
      ctx,
      {
        fileId: input.fileId,
        tenantId: ctx.principal.tenantId,
        ownerId: input.ownerId,
        checksum: input.checksum,
        bytes: input.bytes,
        detectedMime: input.detectedMime,
        onDuplicate: input.onDuplicate,
      },
      ctx.authorize,
    );
  }

  private resolveVisibility(requested: Visibility | undefined): Visibility {
    if (requested === 'public') {
      if (!this.config.defaults.allowPublicFiles) {
        throw fail('FORBIDDEN', { message: 'Public files are disabled.' });
      }
      return 'public';
    }
    return 'private';
  }

  private async tryInstantDedupOnCreate(args: {
    input: CreateUploadInput;
    ctx: RequestContext;
    sql: Awaited<ReturnType<FileService['db']>>;
    filename: string;
    mimeType: string;
    preset: string;
    visibility: Visibility;
    metadata: Record<string, string>;
    reservedOwner: string;
    wanted: boolean;
  }): Promise<Upload | null> {
    const checksum = args.input.checksum;
    if (!checksum) return null;
    const parentId = await resolveFileParent(
      this.config,
      args.sql,
      args.ctx.principal.tenantId,
      args.input.parentId,
    );
    const dedup = await applyInstantDedupOnCreate({
      sql: args.sql,
      config: this.config,
      ctx: args.ctx,
      ownerId: args.reservedOwner,
      checksum,
      bytes: args.input.bytes,
      declaredMime: args.mimeType,
      filename: args.filename,
      rawFilename: args.input.filename,
      preset: args.preset,
      visibility: args.visibility,
      metadata: args.metadata,
      parentId,
      onDuplicate: args.input.onDuplicate,
      wantedDescribe: args.wanted,
      freshSalt: () => this.freshSalt(),
      assertQuota: () =>
        this.assertQuota(args.ctx, args.input.bytes, {
          sql: args.sql,
          ownerId: args.reservedOwner,
          mode: 'chunked',
        }),
    });
    if (!dedup?.handled || !dedup.fileId) return null;
    this.recordDedupTelemetry(args.ctx, dedup);
    await this.emitDedupWebhooks(dedup.fileId, args.ctx, dedup, args.mimeType);
    if (args.wanted) await this.markDescribe(dedup.fileId);
    const record = await this.readFile(dedup.fileId, args.ctx);
    await this.bumpUsageCache(args.ctx.principal.tenantId);
    const file = applyDisclosure(record, dedup.disclosure);
    const now = nowIso();
    return {
      id: `instant_${dedup.fileId}`,
      fileId: dedup.fileId,
      tenantId: args.ctx.principal.tenantId,
      ownerId: args.reservedOwner,
      status: 'verified',
      transport: 'chunked-http',
      partSize: 0,
      declaredBytes: args.input.bytes,
      partCount: 0,
      expiresAt: now,
      receivedParts: [],
      deduplicated: true,
      file,
    };
  }

  private dedupOnDuplicateFromMeta(raw: string): DedupMode | undefined {
    const meta = safeMeta(raw);
    const value = meta.filevoraOnDuplicate;
    if (value === 'store' || value === 'share' || value === 'return-existing') {
      return value;
    }
    return undefined;
  }

  private async runDedupIfConfigured(
    input: {
      fileId: string;
      checksum: string;
      bytes: number;
      detectedMime: string;
      tempObjectKey: string | null;
      onDuplicate?: DedupMode;
      isText?: boolean;
      textContent?: string;
    },
    ctx: RequestContext,
  ): Promise<FileRecord | null> {
    const sql = await this.db();
    const ownerRow = await sql.get<{ owner_id: string }>(
      'SELECT owner_id FROM files WHERE id = ?',
      [input.fileId],
    );
    if (!ownerRow) return null;
    const storage = await this.driver();
    const dedup = await applyDedupAfterVerify(
      {
        sql,
        storage,
        config: this.config,
        ctx,
        fileId: input.fileId,
        tenantId: ctx.principal.tenantId,
        ownerId: ownerRow.owner_id,
        checksum: input.checksum,
        bytes: input.bytes,
        detectedMime: input.detectedMime,
        tempObjectKey: input.tempObjectKey,
        onDuplicate: input.onDuplicate,
        isText: input.isText,
        textContent: input.textContent,
      },
      ctx.authorize,
    );
    if (!dedup.handled || !dedup.fileId) return null;
    this.recordDedupTelemetry(ctx, dedup);
    await this.emitDedupWebhooks(dedup.fileId, ctx, dedup, input.detectedMime);
    await this.finishDescribe(dedup.fileId);
    const record = await this.readFile(dedup.fileId, ctx);
    return applyDisclosure(record, dedup.disclosure);
  }

  private async finishDedupedUpload(
    deduped: FileRecord,
    fileId: string,
    ctx: RequestContext,
    inline: {
      detectedMime: string;
      bytes: number;
      originalKey: string;
    },
  ): Promise<FileRecord> {
    await this.bumpUsageCache(ctx.principal.tenantId);
    if (deduped.id !== fileId) return deduped;
    const record = await this.readFileAfterVerifiedUpload(fileId, ctx, inline);
    return applyDisclosure(record, {
      deduplicated: deduped.deduplicated,
      dedupOutcome: deduped.dedupOutcome,
      duplicateOf: deduped.duplicateOf,
    });
  }

  private async runVerifiedUploadPlaceholder(
    fileId: string,
    inline: {
      detectedMime: string;
      bytes: number;
      originalKey: string;
    },
  ): Promise<Placeholder | null | undefined> {
    if (!this.config.placeholders.enabled) return undefined;
    const sql = await this.db();
    const row = await sql.get<{
      id: string;
      tenant_id: string;
      detected_mime: string | null;
      original_object_key: string | null;
      content_id: string | null;
    }>(
      `SELECT id, tenant_id, detected_mime, original_object_key, content_id
       FROM files WHERE id = ?`,
      [fileId],
    );
    if (!row) return undefined;
    const placeholder = await tryInlineImagePlaceholder({
      sql,
      storage: await this.driver(),
      config: this.config,
      file: {
        id: row.id,
        tenant_id: row.tenant_id,
        detected_mime: inline.detectedMime,
        original_object_key: row.original_object_key ?? inline.originalKey,
        content_id: row.content_id,
      },
      bytes: inline.bytes,
    }).catch(() => null);
    if (placeholder && row.content_id) {
      void recordProgressPlaceholder(fileId, placeholder).catch(
        () => undefined,
      );
    }
    return placeholder;
  }

  private async readFileAfterVerifiedUpload(
    fileId: string,
    ctx: RequestContext,
    inline?: {
      detectedMime: string;
      bytes: number;
      originalKey: string;
    },
  ): Promise<FileRecord> {
    const placeholder = inline
      ? await this.runVerifiedUploadPlaceholder(fileId, inline)
      : undefined;
    const record = await this.readFile(fileId, ctx);
    return placeholder !== undefined ? toRecord(record, placeholder) : record;
  }

  private async acceptOriginal(
    fileId: string,
    key: string,
    mime: string,
    bytes: number,
    body?: Uint8Array,
  ): Promise<boolean> {
    assertDetectedSize(
      mime,
      bytes,
      this.config.safety.typeMaxBytes,
      this.config.defaults.maxFileBytes,
    );
    const scanner = this.config.safety.scanner;
    if (!scanner) return true;
    // A quarantine returns `false` instead of throwing, so the span records
    // the outcome and the code itself rather than failing.
    return this.tel.span(
      'filevora.upload.scan',
      { 'filevora.bytes': bytes },
      async (span) => {
        try {
          const storage = await this.driver();
          const scanBytes =
            body ??
            (storage.localPath
              ? undefined
              : await readAll(await storage.getObject(key)));
          const verdict = await scanner.scan({
            fileId,
            mime,
            ...(scanBytes ? { bytes: scanBytes } : {}),
            ...(storage.localPath && !body
              ? { path: storage.localPath(key) }
              : {}),
          });
          if (verdict === 'infected') {
            span.set({
              'filevora.outcome': 'failed',
              'filevora.error.code': 'MALWARE_DETECTED',
            });
            await this.quarantine(fileId, key, 'MALWARE_DETECTED');
            return false;
          }
          span.set({ 'filevora.outcome': 'succeeded' });
          return true;
        } catch (error) {
          const code = isFileSdkError(error)
            ? error.code
            : 'MALWARE_SCAN_FAILED';
          const quarantined =
            code === 'MALWARE_DETECTED'
              ? 'MALWARE_DETECTED'
              : 'MALWARE_SCAN_FAILED';
          span.set({
            'filevora.outcome': 'failed',
            'filevora.error.code': quarantined,
          });
          await this.quarantine(fileId, key, quarantined);
          return false;
        }
      },
    );
  }

  private async quarantine(
    fileId: string,
    key: string,
    code: 'MALWARE_DETECTED' | 'MALWARE_SCAN_FAILED',
  ): Promise<void> {
    if (key) await this.deleteIfUnshared(key);
    await (
      await this.db()
    ).run(
      `UPDATE files SET upload_state = 'expired', processing_state = ?, metadata_json = ?, updated_at = ? WHERE id = ?`,
      [
        code === 'MALWARE_DETECTED' ? 'quarantined' : 'failed',
        JSON.stringify({ filevoraSafetyError: code }),
        nowIso(),
        fileId,
      ],
    );
  }

  /** Queue or refresh a Gemini description. Stored mode and a key are required. */
  async describeFile(fileId: string, ctx: RequestContext): Promise<FileRecord> {
    return this.traced(
      ctx,
      'process.request',
      () => ({ 'filevora.file.id': fileId }),
      async () => {
        await this.readFile(fileId, ctx);
        if (ctx.policy?.describe === false) return this.readFile(fileId, ctx);
        describeIntent(true, this.config);
        await this.markDescribe(fileId);
        await this.finishDescribe(fileId, {
          retrigger: true,
          requestedBy: ctx.principal.id,
        });
        return this.readFile(fileId, ctx);
      },
    );
  }

  private async hasReadyOptimized(fileId: string): Promise<boolean> {
    const row = await (
      await this.db()
    ).get<{ found: number }>(
      `SELECT 1 AS found FROM variants WHERE file_id = ? AND name = 'optimized' AND status = 'ready'`,
      [fileId],
    );
    return Boolean(row);
  }

  private async markDescribe(fileId: string): Promise<void> {
    await (
      await this.db()
    ).run(
      `UPDATE files SET describe_requested = 1, description_status = 'pending', description_error = NULL, updated_at = ? WHERE id = ?`,
      [nowIso(), fileId],
    );
  }

  private async finishDescribe(
    fileId: string,
    opts: { retrigger?: boolean; requestedBy?: string } = {},
  ): Promise<void> {
    try {
      const row = await (
        await this.db()
      ).get<{
        detected_mime: string | null;
        declared_mime: string;
        processing_state: string;
      }>(
        'SELECT detected_mime, declared_mime, processing_state FROM files WHERE id = ?',
        [fileId],
      );
      const mime = row?.detected_mime || row?.declared_mime || '';
      const media = /^(image|video|audio)\//.test(mime);
      // Media is described when its optimized variant finishes, unless it already finished.
      // A retrigger also runs now when the optimized variant exists: the worker
      // checks the description once, right after that variant and again just
      // before it marks the asset ready. A retrigger that lands after the
      // second check but before `ready` was otherwise never queued. The status
      // is already `pending` here, so a worker check after this point and this
      // call cannot both miss it.
      if (
        media &&
        !(
          opts.retrigger &&
          (row?.processing_state === 'ready' ||
            (await this.hasReadyOptimized(fileId)))
        )
      ) {
        return;
      }
      await enqueueAssetDescription(
        await this.db(),
        await this.driver(),
        this.config,
        fileId,
        {
          allowOriginal: true,
          ...(opts.retrigger ? { retrigger: true } : {}),
          ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}),
        },
      );
    } catch {
      // The asset stays available when a description cannot be queued.
    }
  }

  /**
   * `video.hls` options for an `hls` job. The synthesized transform preset
   * `hls` has none of its own: reuse the newest HLS transform's options.
   */
  private async hlsOptionsFor(
    preset: import('../presets/catalog.js').NamedPreset,
    fileId: string,
    ctx: RequestContext,
  ): Promise<import('../hls/options.js').VideoHlsOptions> {
    if (
      preset.name === HLS_TRANSFORM_PRESET &&
      !Object.hasOwn(this.config.presets, HLS_TRANSFORM_PRESET)
    ) {
      return lastTransformHlsOptions(
        await this.db(),
        ctx.principal.tenantId,
        fileId,
      ).catch(() => ({}));
    }
    return hlsPresetOptions(preset);
  }

  private async enqueuePreset(
    fileId: string,
    mime: string,
    ctx: RequestContext,
  ): Promise<boolean> {
    const row = await (
      await this.db()
    ).get<{ preset: string | null }>('SELECT preset FROM files WHERE id = ?', [
      fileId,
    ]);
    const presetName = row?.preset || this.config.defaults.preset;
    const action = presetQueueAction(presetName, mime, this.config.presets);
    if (action === 'skip') return false;
    await this.queueWebhook(fileId, ctx, 'upload.completed');
    const sync = this.config.processing.mode === 'sync';
    // An HLS-only preset (`video-hls` or a custom lone `video.hls`) runs as
    // job type `hls`. The id stays `preset_{fileId}` so joining, trash, and
    // transform keep finding the upload's job.
    const hlsPreset = findHlsOnlyPreset(presetName, this.config.presets);
    await this.dispatchJob({
      id: sync ? `inline_${fileId}` : `preset_${fileId}`,
      fileId,
      tenantId: ctx.principal.tenantId,
      type: hlsPreset ? HLS_JOB_TYPE : 'preset',
      payload: hlsPreset
        ? hlsJobPayload({
            preset: hlsPreset.name,
            hls: await this.hlsOptionsFor(hlsPreset, fileId, ctx),
            onlyFailed: false,
          })
        : { schemaVersion: 1 },
      maxAttempts: this.config.queue.maxAttempts,
      requestedBy: ctx.principal.id,
    });
    if (!sync) {
      await (
        await this.db()
      ).run(
        `UPDATE files SET processing_state = 'queued', updated_at = ? WHERE id = ? AND processing_state = 'none'`,
        [nowIso(), fileId],
      );
    }
    return true;
  }

  private async checkedWebhook(
    request: WebhookRequest | undefined,
  ): Promise<Record<string, string>> {
    if (!request?.url && !this.config.webhooks.url) return {};
    const url = request?.url ?? this.config.webhooks.url;
    if (!url) return {};
    await assertWebhookUrl(url, this.config);
    const secret = request?.secret || this.config.webhooks.secret;
    if (!secret) {
      throw fail('WEBHOOK_REJECTED', {
        message:
          'A webhook URL needs a secret, from the request or FILEVORA_WEBHOOK_SECRET.',
      });
    }
    return webhookFields(
      { url, ...(request?.secret ? { secret: request.secret } : {}) },
      this.config.webhooks.secret,
    );
  }

  private async queueWebhook(
    fileId: string,
    ctx: RequestContext,
    event: WebhookEventName,
    payloadExtras?: Record<string, unknown>,
  ): Promise<void> {
    const sql = await this.db();
    const { notifyAssetEvent } = await import('../webhooks/notify.js');
    await notifyAssetEvent(
      sql,
      this.config,
      { fileId, tenantId: ctx.principal.tenantId },
      event,
      {
        actor: ctx.principal.id,
        ...(payloadExtras ? { payloadExtras } : {}),
      },
    );
    if (this.config.processing.mode !== 'sync') this.ensureWorker();
  }

  private recordDedupTelemetry(
    ctx: RequestContext,
    dedup: DedupApplyResult,
  ): void {
    const hit = dedup.dedupTelemetry;
    if (!hit) return;
    recordDedupHit(
      this.tel,
      this.config,
      hit.outcome,
      hit.savedBytes,
      ctx.principal.tenantId,
    );
  }

  private async emitDedupWebhooks(
    fileId: string,
    ctx: RequestContext,
    dedup: DedupApplyResult,
    mime: string,
  ): Promise<void> {
    const extras = dedup.eventDeduplicated ? { deduplicated: true } : undefined;
    if (dedup.enqueueProcessing) {
      const queued = await this.enqueuePreset(fileId, mime, ctx);
      if (!queued) {
        await this.queueWebhook(fileId, ctx, 'upload.completed', extras);
      }
    } else if (dedup.processingComplete) {
      await this.queueWebhook(fileId, ctx, 'upload.completed', extras);
      await this.queueWebhook(fileId, ctx, 'processing.completed', extras);
    }
  }

  /**
   * Outbox write for a lifecycle event inside the caller's SQL transaction:
   * the event commits or rolls back with the state change (ADR 0035). The
   * long-poll wake and webhook push wait for `deliverLifecycleEvent`.
   */
  private async recordLifecycleEvent(
    sql: Sql,
    fileId: string,
    ctx: { principal: Principal },
    event: 'file.trashed' | 'file.restored' | 'file.purged',
    extras: WebhookBodyExtras = {},
  ): Promise<RecordedEvent> {
    const { recordAssetEvent } = await import('../webhooks/notify.js');
    return recordAssetEvent(
      sql,
      this.config,
      { fileId, tenantId: ctx.principal.tenantId },
      event,
      { extras, actor: ctx.principal.id, deferWake: true },
    );
  }

  /** After commit: wake long pollers and enqueue the webhook push (best-effort). */
  private async deliverLifecycleEvent(
    recorded: RecordedEvent | undefined,
  ): Promise<void> {
    if (!recorded) return;
    try {
      const sql = await this.db();
      const { deliverRecordedEvent, publishCommittedWake } =
        await import('../webhooks/notify.js');
      await publishCommittedWake(this.config, recorded.tenantId);
      await deliverRecordedEvent(sql, this.config, recorded);
      if (this.config.processing.mode !== 'sync') this.ensureWorker();
    } catch {
      // The event is durable; delivery problems never fail the mutation.
    }
  }

  /**
   * Always write trash lifecycle events to the outbox; enqueue webhook when
   * configured. Uses webhookProgress so trashed/tombstoned rows still produce
   * a body (get()/processingSnapshot do not).
   */
  private async queueTrashWebhook(
    fileId: string,
    ctx: RequestContext,
    event: 'file.trashed' | 'file.restored' | 'file.purged',
    extras: WebhookBodyExtras = {},
  ): Promise<void> {
    try {
      const sql = await this.db();
      const { notifyAssetEvent } = await import('../webhooks/notify.js');
      await notifyAssetEvent(
        sql,
        this.config,
        { fileId, tenantId: ctx.principal.tenantId },
        event,
        { extras, actor: ctx.principal.id },
      );
      if (this.config.processing.mode !== 'sync') this.ensureWorker();
    } catch {
      // Asset state is already stored; event/webhook delivery must not fail the mutation.
    }
  }

  /**
   * Dispatch a job that owns the file's processing state. The file is marked
   * `queued` before the job exists, so a worker that finishes it quickly is
   * never overwritten by a late `queued`. When nothing could be queued, the
   * previous state is put back.
   */
  private async dispatchMarkedQueued(
    input: Parameters<FileService['dispatchJob']>[0],
  ): Promise<void> {
    if (this.config.processing.mode === 'sync') {
      await this.dispatchJob(input);
      return;
    }
    const sql = await this.db();
    const previous = (
      await sql.get<{ processing_state: string }>(
        'SELECT processing_state FROM files WHERE id = ?',
        [input.fileId],
      )
    )?.processing_state;
    await sql.run(
      `UPDATE files SET processing_state = 'queued', updated_at = ? WHERE id = ?`,
      [nowIso(), input.fileId],
    );
    try {
      await this.dispatchJob(input);
    } catch (error) {
      if (previous !== undefined) {
        await sql
          .run(
            `UPDATE files SET processing_state = ? WHERE id = ? AND processing_state = 'queued'`,
            [previous, input.fileId],
          )
          .catch(() => undefined);
      }
      throw error;
    }
  }

  /** BullMQ in every mode except test `sync`, which finishes the job before returning. */
  private async dispatchJob(input: {
    id: string;
    fileId: string;
    tenantId: string;
    type: string;
    payload: Record<string, unknown>;
    maxAttempts: number;
    requestedBy?: string;
    retryOf?: string | null;
  }): Promise<void> {
    const sql = await this.db();
    const { insertJobRow, safeJobDescriptor, finishActiveJobRow } =
      await import('../jobs/store.js');
    await insertJobRow(sql, {
      id: input.id,
      tenantId: input.tenantId,
      fileId: input.fileId,
      type: input.type,
      maxAttempts: input.maxAttempts,
      requestedBy: input.requestedBy ?? 'system',
      retryOf: input.retryOf ?? null,
      descriptor: safeJobDescriptor(input.type, input.payload),
    }).catch(() => undefined);
    if (this.config.processing.mode === 'sync') {
      try {
        const { executeProcessingJob } = await import('../worker/run.js');
        const { executeBulkJob } = await import('../bulk/async.js');
        const { executeArchivePrepareJob } =
          await import('../archive/async.js');
        const { openStorage } = await import('../storage/stage.js');
        // Inline: the job span is a child of the caller's span, no enqueue
        // span and no carrier (ADR 0037 D7).
        await executeProcessingJob(
          sql,
          {
            id: input.id,
            data: {
              fileId: input.fileId,
              tenantId: input.tenantId,
              type: input.type,
              payload: input.payload,
              schemaVersion: 1,
            },
            opts: { attempts: input.maxAttempts },
            attemptsMade: 0,
            source: 'sync',
          },
          this.config,
          {
            runBulkJob: (cfg, s, jobId, payload) =>
              executeBulkJob(this, s, cfg, jobId, payload),
            runArchiveJob: async (cfg, s, jobId, payload) => {
              const storage = await openStorage(cfg.storage);
              try {
                return await executeArchivePrepareJob({
                  config: cfg,
                  sql: s,
                  storage,
                  jobId,
                  payload,
                });
              } finally {
                await storage.close?.();
              }
            },
          },
        );
        // The worker wrote the terminal row with its file update and event in
        // one transaction. A row still active here means that commit failed;
        // leave it for reconciliation (`lost`) exactly like the BullMQ path.
      } catch (error) {
        // The job records the failed asset before throwing. Sync mode has no
        // BullMQ retry, so a row left `queued` for a retry is final here.
        const message =
          error instanceof Error ? error.message : 'The job failed.';
        await finishActiveJobRow(sql, input.id, {
          state: 'failed',
          errorMessage: message,
        });
      }
      return;
    }
    const tel = this.tel;
    const links =
      tel.active && input.retryOf
        ? await this.retryLinks(input.retryOf)
        : undefined;
    await enqueueProcessingJob({
      env: this.config.env,
      redisUrl: this.config.queue.redisUrl,
      id: input.id,
      fileId: input.fileId,
      tenantId: input.tenantId,
      type: input.type,
      payload: input.payload,
      maxAttempts: input.maxAttempts,
      backoffMs: this.config.queue.backoffBaseMs,
      scope: queueScope(this.config),
      failedRetentionDays: this.config.jobs.failedRetentionDays,
      telemetryConfig: this.config,
      ...(links ? { links } : {}),
    });
    this.ensureWorker();
  }

  /**
   * Retry link (ADR 0037 D7): the failed attempt's `traceparent`, stored by
   * the worker when that attempt's span was sampled. None when it is missing.
   */
  private async retryLinks(
    retryOf: string,
  ): Promise<Array<Record<string, string>> | undefined> {
    const traceparent = await readJobTraceLink(
      {
        env: this.config.env,
        redisUrl: this.config.queue.redisUrl,
        scope: queueScope(this.config),
      },
      retryOf,
    );
    return traceparent
      ? [{ traceparent, 'filevora.link.type': 'retry_of' }]
      : undefined;
  }

  private async mapSession(row: SessionRow): Promise<Upload> {
    const parts = await (
      await this.db()
    ).all<PartRow>(
      'SELECT * FROM upload_parts WHERE upload_session_id = ? ORDER BY part_number ASC',
      [row.id],
    );
    return {
      id: row.id,
      fileId: row.file_id,
      tenantId: row.tenant_id,
      ownerId: row.owner_id,
      status: row.status as Upload['status'],
      transport:
        row.transport === 's3-multipart' ? 's3-multipart' : 'chunked-http',
      partSize: row.part_size,
      declaredBytes: row.declared_bytes,
      partCount: row.part_count,
      expiresAt: row.expires_at,
      receivedParts: parts.map(mapPart),
    };
  }

  async createFolder(
    input: { name: string; parentId?: string | null },
    ctx: RequestContext,
  ): Promise<FolderRecord> {
    return createFolderOp(this.config, () => this.db(), input, ctx);
  }

  async listFolders(
    input: ListFoldersInput,
    ctx: RequestContext,
  ): Promise<Page<FolderRecord>> {
    return listFoldersOp(this.config, () => this.db(), input, ctx);
  }

  /**
   * One page of child folders, then files. Ready derived version URLs are
   * signed in process. Does not write `last_accessed_at` or `updated_at`.
   */
  async listFolderContents(
    input: ListFolderContentsInput,
    ctx: RequestContext,
  ): Promise<FolderContents> {
    return listFolderContentsOp(
      this.config,
      () => this.db(),
      () => this.signingKeys()[0] ?? '',
      input,
      ctx,
    );
  }

  async renameFolder(
    id: string,
    input: { name: string },
    ctx: RequestContext,
  ): Promise<FolderRecord> {
    return renameFolderOp(this.config, () => this.db(), id, input, ctx);
  }

  async moveFolder(
    id: string,
    input: { parentId: string | null },
    ctx: RequestContext,
  ): Promise<FolderRecord> {
    return moveFolderOp(this.config, () => this.db(), id, input, ctx);
  }

  /**
   * Permanently delete a folder and reattach its children to its parent.
   * Ignores trash. Does not delete file rows or object bytes.
   */
  async deleteFolder(
    id: string,
    ctx: RequestContext,
  ): Promise<DeleteFolderResult> {
    return deleteFolderOp(this.config, () => this.db(), id, ctx);
  }

  /** Set `trashed_at` on this folder only. Children stay where they are. */
  async trashFolder(id: string, ctx: RequestContext): Promise<FolderRecord> {
    return trashFolderOp(this.config, () => this.db(), id, ctx);
  }

  /** Clear `trashed_at` on this folder only. Children stay where they are. */
  async restoreFolder(id: string, ctx: RequestContext): Promise<FolderRecord> {
    return restoreFolderOp(this.config, () => this.db(), id, ctx);
  }

  /**
   * Move one file. Updates `parent_id` and `updated_at` only.
   * Feature off throws `FOLDERS_DISABLED` and writes nothing.
   */
  async moveFile(
    fileId: string,
    input: { parentId: string | null },
    ctx: RequestContext,
  ): Promise<FileRecord> {
    return this.moveFileParent(fileId, input, ctx);
  }

  private async parentForNewFile(
    sql: Sql,
    ctx: RequestContext,
    parentId: string | null | undefined,
  ): Promise<string | null> {
    return resolveFileParent(
      this.config,
      sql,
      ctx.principal.tenantId,
      parentId,
    );
  }

  private async moveFileParent(
    fileId: string,
    input: { parentId: string | null },
    ctx: RequestContext,
  ): Promise<FileRecord> {
    if (!this.config.defaults.folders) throw fail('FOLDERS_DISABLED');
    if (ctx.authorize) {
      const allowed = await ctx.authorize({
        principal: ctx.principal,
        operation: 'file.move',
        fileId,
        file: null,
      });
      if (!allowed) throw fail('FORBIDDEN');
    }
    const requested = moveParentId(input.parentId);
    const sql = await this.db();
    await sql.transaction(async () => {
      const row = await sql.get<{ id: string }>(
        `SELECT id FROM files
         WHERE id = ? AND tenant_id = ? AND ${LIVE_FILE_PREDICATE}`,
        [fileId, ctx.principal.tenantId],
      );
      if (!row) throw fail('FILE_NOT_FOUND');
      const parentId = await resolveFileParent(
        this.config,
        sql,
        ctx.principal.tenantId,
        requested,
      );
      const now = nowIso();
      await sql.run(
        `UPDATE files SET parent_id = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`,
        [parentId, now, row.id, ctx.principal.tenantId],
      );
      await recordSystemEventRow(sql, this.config, {
        tenantId: ctx.principal.tenantId,
        fileId: row.id,
        type: 'file.moved',
        payload: { fileId: row.id },
        actor: ctx.principal.id,
        webhook: false,
        deferWake: true,
      });
    });
    await publishCommittedWake(this.config, ctx.principal.tenantId);
    return this.readFile(fileId, ctx);
  }

  /**
   * Rename the public display name. Works while folders are off.
   * Updates `display_name` and `updated_at` only.
   */
  /**
   * Store a manual focus point, or clear it, then re-encode smart rows only.
   * Counterparts stay. A disabled feature, a non-image, or a bad point writes nothing.
   */
  async setFocus(
    fileId: string,
    point: { x: number; y: number } | null,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    if (ctx.authorize) {
      const allowed = await ctx.authorize({
        principal: ctx.principal,
        operation: 'file.focus',
        fileId,
        file: null,
      });
      if (!allowed) throw fail('FORBIDDEN');
    }
    if (!this.config.smartCrop.enabled) throw fail('SMART_CROP_DISABLED');
    if (
      point !== null &&
      (!Number.isFinite(point.x) ||
        !Number.isFinite(point.y) ||
        point.x < 0 ||
        point.x > 1 ||
        point.y < 0 ||
        point.y > 1)
    ) {
      throw fail('FOCUS_INVALID');
    }
    const record = await this.readFile(fileId, ctx);
    const mime = record.detectedMime ?? '';
    if (!mime.startsWith('image/')) throw fail('SMART_CROP_UNSUPPORTED');
    const state = record.processingState;
    if (
      state !== 'failed' &&
      state !== 'partially_ready' &&
      state !== 'ready'
    ) {
      throw fail('JOB_NOT_RETRYABLE', {
        message: `Cannot set focus on a file in state ${state}.`,
      });
    }
    const sql = await this.db();
    if (!(await hasFocusJsonColumn(sql))) {
      throw fail('INVALID_CONFIG', {
        message:
          'Smart crop needs the focus column. Run filevora migrate. Nothing was saved.',
      });
    }
    const stored =
      point === null
        ? null
        : JSON.stringify({ x: point.x, y: point.y, source: 'manual' });
    await sql.run(
      `UPDATE files SET focus_json = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`,
      [stored, nowIso(), fileId, ctx.principal.tenantId],
    );
    await this.requeueFile(
      fileId,
      { smartCropOnly: true, onlyFailed: false },
      ctx,
    );
    return this.readFile(fileId, ctx);
  }

  async renameFile(
    fileId: string,
    input: { name: string },
    ctx: RequestContext,
  ): Promise<FileRecord> {
    const name = assertFileDisplayName(input.name);
    if (ctx.authorize) {
      const allowed = await ctx.authorize({
        principal: ctx.principal,
        operation: 'file.rename',
        fileId,
        file: null,
      });
      if (!allowed) throw fail('FORBIDDEN');
    }
    const sql = await this.db();
    await sql.transaction(async () => {
      const row = await sql.get<{ id: string }>(
        `SELECT id FROM files
         WHERE id = ? AND tenant_id = ? AND ${LIVE_FILE_PREDICATE}`,
        [fileId, ctx.principal.tenantId],
      );
      if (!row) throw fail('FILE_NOT_FOUND');
      const now = nowIso();
      await sql.run(
        `UPDATE files SET display_name = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`,
        [name, now, row.id, ctx.principal.tenantId],
      );
      await recordSystemEventRow(sql, this.config, {
        tenantId: ctx.principal.tenantId,
        fileId: row.id,
        type: 'file.renamed',
        payload: { fileId: row.id },
        actor: ctx.principal.id,
        webhook: false,
        deferWake: true,
      });
    });
    await publishCommittedWake(this.config, ctx.principal.tenantId);
    return this.readFile(fileId, ctx);
  }

  private async audit(
    sql: Sql,
    principal: Principal,
    fileId: string,
    action: string,
    details: Record<string, unknown>,
  ): Promise<void> {
    const { recordSystemEvent } = await import('../webhooks/notify.js');
    await recordSystemEvent(sql, this.config, {
      tenantId: principal.tenantId,
      fileId,
      type: `audit.${action}`,
      payload: { action, details },
      actor: principal.id,
    }).catch(() => undefined);
  }
}

function mapPart(row: PartRow): UploadPartRecord {
  return {
    partNumber: row.part_number,
    etag: row.etag,
    bytes: row.bytes,
    checksum: row.checksum,
    completedAt: row.completed_at,
  };
}

async function loadVariants(sql: Sql, fileId: string): Promise<FileVariant[]> {
  const rows = await sql.all<{
    id: string;
    file_id: string;
    name: string;
    recipe_id: string;
    recipe_version: number;
    mime: string;
    bytes: number;
    width: number | null;
    height: number | null;
    duration_ms: number | null;
    checksum: string;
    status: string;
    created_at: string;
    metadata_json: string | null;
  }>(
    `SELECT id, file_id, name, recipe_id, recipe_version, mime, bytes, width, height, duration_ms, checksum, status, created_at, ${await versionMetadataSelect(sql)}
     FROM variants WHERE file_id = ? AND status IN ('ready', 'failed') ORDER BY name ASC`,
    [fileId],
  );
  return rows.map((row) => {
    const hls =
      row.name === 'hls' ? hlsVersionDetails(row.metadata_json) : null;
    const failed = row.status === 'failed';
    const crop = failed ? undefined : readVersionCrop(row.metadata_json);
    const errorCode = failed
      ? readVersionCropErrorCode(row.metadata_json)
      : undefined;
    return {
      id: row.id,
      fileId: row.file_id,
      name: row.name,
      recipeId: row.recipe_id,
      recipeVersion: row.recipe_version,
      mimeType: row.mime,
      bytes: row.bytes,
      ...(row.width ? { width: row.width } : {}),
      ...(row.height ? { height: row.height } : {}),
      ...(row.duration_ms ? { durationMs: row.duration_ms } : {}),
      checksum: row.checksum,
      status: failed ? ('failed' as const) : ('ready' as const),
      createdAt: row.created_at,
      ...(crop ? { crop } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(hls ? { hls } : {}),
    };
  });
}

/** Public HLS details of an `hls` row; internal fields (segment count, encoder) stay out. */
function hlsVersionDetails(
  raw: string | null,
): import('../types/index.js').HlsVersionDetails | null {
  const meta = readHlsMetadata(raw);
  if (!meta) return null;
  return {
    packageId: meta.packageId,
    segmentSeconds: meta.segmentSeconds,
    segmentFormat: meta.segmentFormat,
    audio: meta.audio,
    renditions: meta.renditions.map((rendition) => ({ ...rendition })),
  };
}

async function attachTags(sql: Sql, record: FileRecord): Promise<void> {
  const tags = await sql
    .all<{ tag: string; category: string }>(
      'SELECT tag, category FROM filevora_asset_tags WHERE asset_id = ? ORDER BY category, tag',
      [record.id],
    )
    .catch(() => []);
  record.tags = tags;
  if (record.description) record.description.tags = tags;
}

function mapTrashReason(value: string | null | undefined): TrashReason | null {
  if (value === 'user' || value === 'retention') return value;
  return null;
}

/**
 * A missing folder row reads as `parentId: null` and is not rewritten.
 * A trashed folder row still exists, so that id is kept.
 */
async function mapFile(sql: Sql, row: FileRow): Promise<FileRecord> {
  const storedParent = row.parent_id ?? null;
  let parentId = storedParent;
  if (storedParent) {
    const folder = await sql.get<{ id: string }>(
      `SELECT id FROM filevora_folders WHERE id = ? AND tenant_id = ?`,
      [storedParent, row.tenant_id],
    );
    if (!folder) parentId = null;
  }
  const focusJson = (await hasFocusJsonColumn(sql))
    ? (row.focus_json ?? null)
    : null;
  const manual = readManualFocus(focusJson);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    ownerId: row.owner_id,
    originalName: row.original_name,
    parentId,
    displayName: row.display_name ? row.display_name : row.id,
    declaredMime: row.declared_mime,
    detectedMime: row.detected_mime,
    bytes: row.bytes,
    checksum: row.checksum,
    visibility: row.visibility === 'public' ? 'public' : 'private',
    uploadState: row.upload_state as FileRecord['uploadState'],
    processingState: row.processing_state as FileRecord['processingState'],
    preset: row.preset,
    ...(manual
      ? { focus: { x: manual.x, y: manual.y, source: 'manual' as const } }
      : {}),
    metadata: publicMetadata(row.metadata_json),
    attrs: publicAttrs(safeMeta(row.metadata_json)),
    tags: [],
    libraryHidden: row.library_hidden === 1,
    textContent: row.text_content ?? null,
    pinned: row.pinned === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
    trashedAt: row.trashed_at ?? null,
    purgeAfter: row.purge_after ?? null,
    trashReason: mapTrashReason(row.trash_reason),
    ...(row.describe_requested || row.description_status
      ? {
          description: {
            long: row.description_long ?? null,
            short: row.description_short ?? null,
            status:
              row.description_status === 'pending' ||
              row.description_status === 'done' ||
              row.description_status === 'failed'
                ? row.description_status
                : null,
            error: row.description_error ?? null,
            describedAt: row.described_at ?? null,
            model: row.description_model ?? null,
            tags: [],
          },
        }
      : {}),
    variants: [],
  };
}

function publicMetadata(raw: string): Record<string, string> {
  const metadata = safeMeta(raw);
  delete metadata.filevoraWebhookSecret;
  return metadata;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertUploadFields(input: {
  filename: unknown;
  mimeType: unknown;
  bytes: unknown;
}): void {
  if (
    typeof input?.filename !== 'string' ||
    !input.filename ||
    typeof input.mimeType !== 'string' ||
    !input.mimeType ||
    typeof input.bytes !== 'number' ||
    !Number.isFinite(input.bytes)
  ) {
    throw fail('INVALID_CONFIG', {
      message: 'filename, mimeType, and bytes are required.',
    });
  }
}

/** The `after` cursor that resumes right after this event (ADR 0035). */
function eventCursorOf(event: { createdAt: string; id: string }): string {
  return Buffer.from(
    JSON.stringify({ createdAt: event.createdAt, id: event.id }),
    'utf8',
  ).toString('base64url');
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
  });
}

function webhookRequest(value: unknown): WebhookRequest | undefined {
  if (!isRecord(value) || typeof value.url !== 'string') return undefined;
  return {
    url: value.url,
    ...(typeof value.secret === 'string' ? { secret: value.secret } : {}),
  };
}

function withoutWebhook(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const next = { ...value };
  delete next.webhook;
  return next;
}

function hostMetadataRecord(input: unknown): Record<string, string> {
  try {
    return metadataObject(input);
  } catch (error) {
    if (isFileSdkError(error)) throw error;
    throw fail('INVALID_CONFIG', {
      message: error instanceof Error ? error.message : 'Invalid metadata.',
    });
  }
}

function hostMetadataJson(input: unknown): string {
  return JSON.stringify(hostMetadataRecord(input));
}

function normaliseManualTags(
  tags: Array<{ tag: string; category?: string }>,
): Array<{ tag: string; category: string }> {
  if (!Array.isArray(tags)) {
    throw fail('INVALID_CONFIG', { message: 'tags must be an array.' });
  }
  const seen = new Set<string>();
  const output: Array<{ tag: string; category: string }> = [];
  for (const entry of tags) {
    const tag = entry?.tag?.trim().toLowerCase();
    const category = (entry?.category ?? 'custom').trim().toLowerCase();
    if (!tag || tag.length > 64 || !/^[a-z0-9][a-z0-9_-]*$/.test(tag)) {
      throw fail('INVALID_CONFIG', { message: 'A tag name is invalid.' });
    }
    if (
      ![
        'subject',
        'action',
        'style',
        'purpose',
        'emotion',
        'kind',
        'language',
        'custom',
      ].includes(category)
    ) {
      throw fail('INVALID_CONFIG', { message: 'A tag category is invalid.' });
    }
    const key = `${category}:${tag}`;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push({ tag, category });
  }
  if (output.length > 32) {
    throw fail('INVALID_CONFIG', {
      message: 'An asset can have at most 32 tags.',
    });
  }
  return output;
}

function quotaFailureMetadata(error: unknown): Record<string, string> {
  if (
    !isFileSdkError(error) ||
    error.code !== 'QUOTA_EXCEEDED' ||
    !error.context
  )
    return {};
  const context = error.context;
  const fields: Record<string, string> = {};
  if (typeof context.limitBytes === 'number') {
    fields.filevoraQuotaLimitBytes = String(context.limitBytes);
  }
  if (typeof context.usedBytes === 'number') {
    fields.filevoraQuotaUsedBytes = String(context.usedBytes);
  }
  if (typeof context.requestedBytes === 'number') {
    fields.filevoraQuotaRequestedBytes = String(context.requestedBytes);
  }
  if (context.scope === 'tenant' || context.scope === 'owner') {
    fields.filevoraQuotaScope = context.scope;
  }
  return fields;
}

function safeMeta(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {};
    return parsed as Record<string, string>;
  } catch {
    return {};
  }
}

function remotePathSegment(raw: string): string {
  try {
    return new URL(raw).pathname.split('/').pop() ?? '';
  } catch {
    return '';
  }
}

function remoteFilename(raw: string): string {
  const name = remotePathSegment(raw);
  return name.length > 0 ? name : 'remote';
}

function moveParentId(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length === 0) {
    throw fail('FOLDER_NOT_FOUND');
  }
  return value;
}

function isMostlyText(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  for (const byte of bytes) {
    if (byte === 0) return false;
  }
  return true;
}

function compatibleMime(declared: string, detected: string): boolean {
  if (
    (declared ===
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
      declared ===
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      declared ===
        'application/vnd.openxmlformats-officedocument.presentationml.presentation') &&
    detected === 'application/zip'
  ) {
    return true;
  }
  return false;
}
