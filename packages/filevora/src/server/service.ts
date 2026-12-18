import { bindServiceAccept } from './service-bind-accept.js';
import { bindServiceBulk } from './service-bind-bulk.js';
import { bindServiceCore } from './service-bind-core.js';
import { bindServiceDedupHooks } from './service-bind-dedup-hooks.js';
import { bindServiceDelivery } from './service-bind-delivery.js';
import { bindServiceDerive } from './service-bind-derive.js';
import { bindServiceDirect } from './service-bind-direct.js';
import { bindServiceEvents } from './service-bind-events.js';
import { bindServiceJobs } from './service-bind-jobs.js';
import { bindServiceMetadata } from './service-bind-metadata.js';
import { bindServiceProgress } from './service-bind-progress.js';
import { bindServiceRead } from './service-bind-read.js';
import { bindServiceRemote } from './service-bind-remote.js';
import { bindServiceRetention } from './service-bind-retention.js';
import { bindServiceSession } from './service-bind-session.js';
import { bindServiceTrash } from './service-bind-trash.js';

bindServiceAccept();
bindServiceBulk();
bindServiceCore();
bindServiceDedupHooks();
bindServiceDelivery();
bindServiceDerive();
bindServiceDirect();
bindServiceEvents();
bindServiceJobs();
bindServiceMetadata();
bindServiceProgress();
bindServiceRead();
bindServiceRemote();
bindServiceRetention();
bindServiceSession();
bindServiceTrash();
import type {
  ArchiveCreateInput,
  ArchiveGrant,
  ArchiveStatusReport,
  BatchFileOpResult,
  BulkInput,
  BulkJobRef,
  BulkResult,
  DedupMode,
  DeleteFileOptions,
  DeleteFolderResult,
  DeliveryResult,
  DuplicateReportGroup,
  DuplicateReportOptions,
  EmptyTrashOptions,
  EmptyTrashReport,
  FileRecord,
  FolderContents,
  FolderRecord,
  GetFileOptions,
  GetUsageOptions,
  HlsDeliveryResult,
  HlsInfo,
  HlsUrlResult,
  Page,
  ProcessingJob,
  PurgeExpiredTrashReport,
  PurgeFileResult,
  SemanticSearchFilesInput,
  SemanticSearchFilesPage,
  TrashStatsReport,
  Upload,
  UsageReport,
  Visibility,
} from '../types/index.js';
import type {
  CreateUploadInput,
  DirectUploadGrant,
  OpenedContent,
  TransformLaunch,
  TransformRequest,
  WatchProgressOptions,
} from './service-model.js';
import type { DoctorReport } from '../diagnostics/doctor.js';
import type { ListFolderContentsInput } from './folder-contents.js';
import type { ListFoldersInput } from './folders.js';
import type { ListQueryInput } from './list-query.js';
import type { MediaTransform } from '../processors/ffmpeg.js';
import type { OpenedArchiveStream } from '../archive/stream.js';
import type { PresetSummary } from '../presets/catalog.js';
import type { ProgressEvent } from '../progress/event.js';
import type { RequestContext } from './request-context.js';
import type { ResolvedConfig } from '../config/load.js';
import type { WebhookRequest } from '../webhooks/target.js';
import { ServiceRuntime, type ServiceHandle } from './service-runtime.js';

export class FileService {
  readonly #rt: ServiceHandle;

  constructor(readonly config: ResolvedConfig) {
    this.#rt = new ServiceRuntime(config) as ServiceHandle;
  }

  async close(): Promise<void> {
    return this.#rt.close();
  }

  /** Metadata connection. Private on the published type; tests open it directly. */
  private db(): ReturnType<ServiceHandle['db']> {
    return this.#rt.db();
  }

  /** Object storage. Private on the published type; tests inspect objects directly. */
  private driver(): ReturnType<ServiceHandle['driver']> {
    return this.#rt.driver();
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
    return this.#rt.process(fileId, input, ctx);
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
    return this.#rt.createDirectUpload(input, ctx);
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
    return this.#rt.completeDirectUpload(sessionId, input, ctx);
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
    return this.#rt.mergePdfs(assetIds, ctx, describe, parentId);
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
    return this.#rt.splitPdf(assetId, ranges, ctx, describe, parentId);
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
    return this.#rt.transform(assetId, input, ctx);
  }

  async touch(fileId: string, ctx: RequestContext): Promise<void> {
    return this.#rt.touch(fileId, ctx);
  }

  async retentionSweep(opts: { dryRun?: boolean } = {}, ctx: RequestContext) {
    return this.#rt.retentionSweep(opts, ctx);
  }

  /**
   * Cross-tenant retention + expired-trash sweep for the worker scheduler.
   * Uses purgeFile so audit rows and file.trashed / file.purged webhooks fire.
   */
  async retentionCleanupAll(opts: { dryRun?: boolean } = {}) {
    return this.#rt.retentionCleanupAll(opts);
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
    return this.#rt.normalize(fileId, input, ctx);
  }

  async cancelJob(jobId: string, ctx: RequestContext): Promise<ProcessingJob> {
    return this.#rt.cancelJob(jobId, ctx);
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
    return this.#rt.listJobs(ctx, filter);
  }

  /**
   * Enqueue a new job that retries a failed/cancelled/lost one (`retry_of`).
   * Does not reopen the old job.
   */
  async retryJob(
    jobId: string,
    ctx: RequestContext,
  ): Promise<import('../types/index.js').JobSummary> {
    return this.#rt.retryJob(jobId, ctx);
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
    return this.#rt.retryJobs(filter, ctx, opts);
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
    return this.#rt.reprocessFile(fileId, options, ctx);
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
    return this.#rt.replayEvents(ctx, input);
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
    return this.#rt.listEvents(ctx, filter);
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
    yield* this.#rt.watchEvents(ctx, opts);
  }

  async processingSnapshot(
    fileId: string,
    ctx: RequestContext,
    opts?: { baseUrl?: string },
  ): Promise<ProgressEvent> {
    return this.#rt.processingSnapshot(fileId, ctx, opts);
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
    yield* this.#rt.watchProgress(fileId, ctx, opts);
  }

  async getJob(jobId: string, ctx: RequestContext): Promise<ProcessingJob> {
    return this.#rt.getJob(jobId, ctx);
  }

  ensureWorker(): number {
    return this.#rt.ensureWorker();
  }

  /** The `filevora doctor` report for this instance's config. `GET /health` serves it. */
  async doctor(): Promise<DoctorReport> {
    return this.#rt.doctor();
  }

  /** Create the Filevora tables in the host database, like `filevora migrate`. Stored mode only. */
  async migrate(): Promise<{ ok: true; mode: 'stored' }> {
    return this.#rt.migrate();
  }

  /** Built-in presets plus the custom presets in this instance's config. */
  listPresets(): PresetSummary[] {
    return this.#rt.listPresets();
  }

  async createUpload(
    input: CreateUploadInput,
    ctx: RequestContext,
  ): Promise<Upload> {
    return this.#rt.createUpload(input, ctx);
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
    return this.#rt.createFromUrl(input, ctx);
  }

  async partUploadUrls(
    sessionId: string,
    ctx: RequestContext,
  ): Promise<Record<string, string>> {
    return this.#rt.partUploadUrls(sessionId, ctx);
  }

  async getUpload(id: string, ctx: RequestContext): Promise<Upload> {
    return this.#rt.getUpload(id, ctx);
  }

  async writePart(
    sessionId: string,
    partNumber: number,
    body: Uint8Array,
    ctx: RequestContext,
  ): Promise<{ partNumber: number; etag: string; bytes: number }> {
    return this.#rt.writePart(sessionId, partNumber, body, ctx);
  }

  async completeUpload(
    sessionId: string,
    input: {
      parts?: Array<{ partNumber: number; etag: string }>;
      checksum?: string;
    },
    ctx: RequestContext,
  ): Promise<FileRecord> {
    return this.#rt.completeUpload(sessionId, input, ctx);
  }

  async abortUpload(sessionId: string, ctx: RequestContext): Promise<void> {
    return this.#rt.abortUpload(sessionId, ctx);
  }

  async get(
    fileId: string,
    ctx: RequestContext,
    opts?: GetFileOptions & { detailed?: boolean },
  ): Promise<FileRecord> {
    return this.#rt.get(fileId, ctx, opts);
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
    return this.#rt.getMany(assetIds, ctx, opts);
  }

  async listFileIds(
    query: { limit?: number; cursor?: string },
    ctx: RequestContext,
  ): Promise<{ fileIds: string[]; nextCursor: string | null }> {
    return this.#rt.listFileIds(query, ctx);
  }

  async list(
    query: ListQueryInput,
    ctx: RequestContext,
  ): Promise<Page<FileRecord>> {
    return this.#rt.list(query, ctx);
  }

  /** Live tenant duplicates of one file (ADR 0039). Works when dedup.mode is off. */
  async findDuplicates(
    fileId: string,
    ctx: RequestContext,
  ): Promise<FileRecord[]> {
    return this.#rt.findDuplicates(fileId, ctx);
  }

  /** Tenant duplicate groups (requires dedup.report). */
  async duplicateReport(
    ctx: RequestContext,
    options: DuplicateReportOptions = {},
  ): Promise<Page<DuplicateReportGroup>> {
    return this.#rt.duplicateReport(ctx, options);
  }

  /**
   * Semantic search over described assets. Stored mode and a Gemini key are required.
   *
   * @experimental Shipped and tested, but excluded from the 1.0 semver stability promise.
   */
  async semanticSearch(
    input: SemanticSearchFilesInput,
    ctx: RequestContext,
  ): Promise<SemanticSearchFilesPage> {
    return this.#rt.semanticSearch(input, ctx);
  }

  async delete(
    fileId: string,
    ctx: RequestContext,
    opts?: DeleteFileOptions,
  ): Promise<PurgeFileResult> {
    return this.#rt.delete(fileId, ctx, opts);
  }

  async trash(fileId: string, ctx: RequestContext): Promise<FileRecord> {
    return this.#rt.trash(fileId, ctx);
  }

  async restore(fileId: string, ctx: RequestContext): Promise<FileRecord> {
    return this.#rt.restore(fileId, ctx);
  }

  async purge(fileId: string, ctx: RequestContext): Promise<PurgeFileResult> {
    return this.#rt.purge(fileId, ctx);
  }

  async emptyTrash(
    ctx: RequestContext,
    options: EmptyTrashOptions = {},
  ): Promise<EmptyTrashReport> {
    return this.#rt.emptyTrash(ctx, options);
  }

  /**
   * Permanently delete trashed files whose purge_after has elapsed.
   * Scoped to the request tenant. Does not run retention max-age/unused.
   */
  async purgeExpiredTrash(
    opts: { dryRun?: boolean } = {},
    ctx: RequestContext,
  ): Promise<PurgeExpiredTrashReport> {
    return this.#rt.purgeExpiredTrash(opts, ctx);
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
    return this.#rt.getUsage(ctx, options);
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
    return this.#rt.getUsageAll(ctx, opts);
  }

  /** Counts and bytes of trashed files, optionally scoped to one tenant. */
  async trashStats(
    ctx: RequestContext,
    opts: { allTenants?: boolean } = {},
  ): Promise<TrashStatsReport> {
    return this.#rt.trashStats(ctx, opts);
  }

  async trashMany(
    fileIds: string[],
    ctx: RequestContext,
  ): Promise<BatchFileOpResult[]> {
    return this.#rt.trashMany(fileIds, ctx);
  }

  async restoreMany(
    fileIds: string[],
    ctx: RequestContext,
  ): Promise<BatchFileOpResult[]> {
    return this.#rt.restoreMany(fileIds, ctx);
  }

  async bulk(
    input: BulkInput,
    ctx: RequestContext,
  ): Promise<BulkResult | BulkJobRef> {
    return this.#rt.bulk(input, ctx);
  }

  async getBulk(bulkId: string, ctx: RequestContext): Promise<BulkResult> {
    return this.#rt.getBulk(bulkId, ctx);
  }

  async createArchive(
    input: ArchiveCreateInput & { baseUrl?: string },
    ctx: RequestContext,
  ): Promise<ArchiveGrant> {
    return this.#rt.createArchive(input, ctx);
  }

  async getArchive(
    archiveId: string,
    ctx: RequestContext,
  ): Promise<ArchiveStatusReport> {
    return this.#rt.getArchive(archiveId, ctx);
  }

  async cancelArchive(
    archiveId: string,
    ctx: RequestContext,
  ): Promise<ArchiveStatusReport> {
    return this.#rt.cancelArchive(archiveId, ctx);
  }

  async openArchiveStream(
    token: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<OpenedArchiveStream> {
    return this.#rt.openArchiveStream(token, options);
  }

  async getDeliveryUrls(
    fileId: string,
    input: { expiresInSeconds?: number; baseUrl: string; proxy?: boolean },
    ctx: RequestContext,
  ): Promise<DeliveryResult> {
    return this.#rt.getDeliveryUrls(fileId, input, ctx);
  }

  async openOriginal(
    token: string,
    range?: { start: number; end?: number },
    ip?: string,
  ): Promise<OpenedContent> {
    return this.#rt.openOriginal(token, range, ip);
  }

  async openPublic(
    assetId: string,
    version: string,
    range?: { start: number; end?: number },
  ): Promise<OpenedContent> {
    return this.#rt.openPublic(assetId, version, range);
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
    return this.#rt.openHlsPrivate(token, subPath, range);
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
    return this.#rt.openHlsPublic(fileId, subPath, range);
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
    return this.#rt.getHlsUrl(fileId, options, ctx);
  }

  /** @experimental HLS output (ADR 0030). Package metadata, without URLs or keys. */
  async getHlsInfo(fileId: string, ctx: RequestContext): Promise<HlsInfo> {
    return this.#rt.getHlsInfo(fileId, ctx);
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
    return this.#rt.signUrl(assetId, options, ctx);
  }

  async patchAttrs(
    assetId: string,
    attrs: Record<string, string>,
    ctx: RequestContext,
    mode: 'merge' | 'replace' = 'merge',
  ): Promise<FileRecord> {
    return this.#rt.patchAttrs(assetId, attrs, ctx, mode);
  }

  async replaceTags(
    assetId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    return this.#rt.replaceTags(assetId, tags, ctx);
  }

  async addTags(
    assetId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    return this.#rt.addTags(assetId, tags, ctx);
  }

  async removeTags(
    assetId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    return this.#rt.removeTags(assetId, tags, ctx);
  }

  async setFavorite(
    assetId: string,
    favorite: boolean,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    return this.#rt.setFavorite(assetId, favorite, ctx);
  }

  async setLibraryHidden(
    assetId: string,
    hidden: boolean,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    return this.#rt.setLibraryHidden(assetId, hidden, ctx);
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
    return this.#rt.createTextFile(input, ctx);
  }

  /** Always an HMAC URL on this service, never an S3 presign. */
  async signProxyUrl(
    assetId: string,
    options: { version?: string; expiresIn?: number; baseUrl?: string } = {},
    ctx: RequestContext,
  ): Promise<{ url: string; expiresAt: string }> {
    return this.#rt.signProxyUrl(assetId, options, ctx);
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
    return this.#rt.mintDownloadTicket(assetId, options, ctx);
  }

  async setVisibility(
    assetId: string,
    visibility: Visibility,
    ctx: RequestContext,
  ): Promise<FileRecord> {
    return this.#rt.setVisibility(assetId, visibility, ctx);
  }

  async revokeUrls(
    assetId: string,
    ctx: RequestContext,
  ): Promise<{ fileId: string; revoked: true }> {
    return this.#rt.revokeUrls(assetId, ctx);
  }

  /** Queue or refresh a Gemini description. Stored mode and a key are required. */
  async describeFile(fileId: string, ctx: RequestContext): Promise<FileRecord> {
    return this.#rt.describeFile(fileId, ctx);
  }

  async createFolder(
    input: { name: string; parentId?: string | null },
    ctx: RequestContext,
  ): Promise<FolderRecord> {
    return this.#rt.createFolder(input, ctx);
  }

  async listFolders(
    input: ListFoldersInput,
    ctx: RequestContext,
  ): Promise<Page<FolderRecord>> {
    return this.#rt.listFolders(input, ctx);
  }

  /**
   * One page of child folders, then files. Ready derived version URLs are
   * signed in process. Does not write `last_accessed_at` or `updated_at`.
   */
  async listFolderContents(
    input: ListFolderContentsInput,
    ctx: RequestContext,
  ): Promise<FolderContents> {
    return this.#rt.listFolderContents(input, ctx);
  }

  async renameFolder(
    id: string,
    input: { name: string },
    ctx: RequestContext,
  ): Promise<FolderRecord> {
    return this.#rt.renameFolder(id, input, ctx);
  }

  async moveFolder(
    id: string,
    input: { parentId: string | null },
    ctx: RequestContext,
  ): Promise<FolderRecord> {
    return this.#rt.moveFolder(id, input, ctx);
  }

  /**
   * Permanently delete a folder and reattach its children to its parent.
   * Ignores trash. Does not delete file rows or object bytes.
   */
  async deleteFolder(
    id: string,
    ctx: RequestContext,
  ): Promise<DeleteFolderResult> {
    return this.#rt.deleteFolder(id, ctx);
  }

  /** Set `trashed_at` on this folder only. Children stay where they are. */
  async trashFolder(id: string, ctx: RequestContext): Promise<FolderRecord> {
    return this.#rt.trashFolder(id, ctx);
  }

  /** Clear `trashed_at` on this folder only. Children stay where they are. */
  async restoreFolder(id: string, ctx: RequestContext): Promise<FolderRecord> {
    return this.#rt.restoreFolder(id, ctx);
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
    return this.#rt.moveFile(fileId, input, ctx);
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
    return this.#rt.setFocus(fileId, point, ctx);
  }

  async renameFile(
    fileId: string,
    input: { name: string },
    ctx: RequestContext,
  ): Promise<FileRecord> {
    return this.#rt.renameFile(fileId, input, ctx);
  }
}

export type { RequestContext } from './request-context.js';
export type {
  CreateUploadInput,
  DirectUploadGrant,
  OpenedContent,
  TransformLaunch,
  TransformRequest,
  WatchProgressOptions,
} from './service-model.js';
