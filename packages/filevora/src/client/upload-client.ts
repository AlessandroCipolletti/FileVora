import { ERROR_CODES, type ErrorCode } from '../errors/catalog.js';
import { FileSdkError, fail } from '../errors/error.js';
import type {
  ArchiveCreateInput,
  ArchiveGrant,
  ArchiveStatusReport,
  BulkInput,
  BulkJobRef,
  BulkResult,
  DedupMode,
  DeleteFolderResult,
  FileRecord,
  FolderContents,
  FolderRecord,
  GetUsageOptions,
  Page,
  SemanticSearchFilesInput,
  SemanticSearchFilesPage,
  UsageReport,
} from '../types/index.js';
import { sha256HexFromBlob } from './sha256.js';
import { type ProcessingUpdate, readEventStream } from './progress-stream.js';
import {
  createIndexedDbResumeStore,
  createMemoryResumeStore,
  type ResumeRecord,
  type ResumeStore,
  resumeKey,
} from './resume-store.js';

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

type HeaderSource = Headers | Record<string, string> | Array<[string, string]>;

type ListenerMap = {
  progress: Set<(progress: UploadProgress) => void>;
  state: Set<(state: UploadState) => void>;
};

interface SessionResponse extends ResumeRecord {
  id: string;
  status: string;
  receivedParts: Array<{ partNumber: number; bytes: number }>;
  partUrls?: Record<string, string>;
}

/**
 * Browser upload helper. This module does not import Node or storage credentials.
 *
 * `complete()` means the original bytes are stored. It does not mean a
 * derivative has been produced. Use `waitForProcessing` for that.
 */
export function createUploadClient(options: UploadClientOptions) {
  if (!options?.endpoint)
    throw fail('INVALID_CONFIG', {
      message: 'createUploadClient requires an endpoint.',
    });
  const endpoint = options.endpoint.replace(/\/$/, '');
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const partConcurrency = options.partConcurrency ?? 4;
  const fileConcurrency = options.fileConcurrency ?? 3;
  const maxAttempts = options.retry?.maxAttempts ?? 5;
  const baseDelayMs = options.retry?.baseDelayMs ?? 10;
  const gate = createGate(fileConcurrency);
  const progressChannel = options.progress?.channel ?? 'sse';
  const progressPollMs = options.progress?.pollMs ?? 1000;
  const computeChecksum = options.computeChecksum === true;
  let store = options.resumeStore;
  const sinceLoad: UploadHistoryItem[] = [];
  const rememberVersions = (fileId: string, update: ProcessingUpdate) => {
    const versions = update.versions;
    if (!versions) return;
    const item = sinceLoad.find((entry) => entry.fileId === fileId);
    if (!item) return;
    item.originalUrl = versions._original?.url;
    item.variants = Object.entries(versions)
      .filter(([name]) => name !== '_original')
      .map(([name, version]) => ({
        name,
        url: version.url ?? '',
        mimeType: version.mime ?? '',
      }));
  };
  let historySeq = 0;

  function storeFor(uploadOptions: UploadOptions | undefined): ResumeStore {
    if (store) return store;
    if (
      uploadOptions?.resume?.strategy === 'memory' ||
      uploadOptions?.resume?.enabled === false
    ) {
      store = createMemoryResumeStore();
      return store;
    }
    store = createIndexedDbResumeStore();
    return store;
  }

  function upload(file: File, uploadOptions: UploadOptions = {}): UploadTask {
    const listeners: ListenerMap = { progress: new Set(), state: new Set() };
    const item: UploadHistoryItem = {
      localId: `upl_${(historySeq += 1)}`,
      filename: file.name,
      status: 'queued',
      bytesUploaded: 0,
      totalBytes: file.size,
      percentage: 0,
    };
    sinceLoad.push(item);
    let state: UploadState = 'queued';
    const control = { paused: false, cancelled: false };
    let currentAbort: AbortController | undefined;
    let session: SessionResponse | undefined;
    const setState = (next: UploadState) => {
      state = next;
      item.status = next;
      for (const listener of listeners.state) listener(next);
    };
    const task: UploadTask = {
      get state() {
        return state;
      },
      on(event, listener) {
        if (event === 'progress')
          listeners.progress.add(
            listener as (progress: UploadProgress) => void,
          );
        else listeners.state.add(listener as (state: UploadState) => void);
      },
      pause() {
        if (state === 'completed' || state === 'cancelled') return;
        control.paused = true;
        currentAbort?.abort();
        setState('paused');
      },
      resume() {
        if (!control.paused) return;
        control.paused = false;
        setState('uploading');
      },
      async cancel() {
        control.cancelled = true;
        control.paused = false;
        currentAbort?.abort();
        if (session) {
          await request(doFetch, `${endpoint}/uploads/${session.id}/abort`, {
            method: 'POST',
            headers: await headers(options.headers),
          }).catch(() => undefined);
        }
        if (uploadOptions.resume?.enabled !== false) {
          await storeFor(uploadOptions).delete(
            resumeKey(endpoint, fingerprint(file)),
          );
        }
        setState('cancelled');
      },
      complete: () => result,
    };

    const result = (async () => {
      await gate.acquire();
      try {
        setState('uploading');
        const record =
          uploadOptions.resume?.enabled === false
            ? ((await uploadDirect(file, {
                filename: file.name,
                mimeType: file.type || 'application/octet-stream',
                ...(uploadOptions.preset
                  ? { preset: uploadOptions.preset }
                  : {}),
                ...(uploadOptions.describe !== undefined
                  ? { describe: uploadOptions.describe }
                  : {}),
              })) as unknown as UploadedFile)
            : await runUpload(file, uploadOptions, {
                endpoint,
                doFetch,
                headers: options.headers,
                partConcurrency,
                maxAttempts,
                baseDelayMs,
                computeChecksum,
                control,
                setAbort: (controller) => {
                  currentAbort = controller;
                },
                onProgress: (progress) => {
                  item.bytesUploaded = progress.bytesUploaded;
                  item.totalBytes = progress.totalBytes;
                  item.percentage = progress.percentage;
                  uploadOptions.onProgress?.(progress);
                  for (const listener of listeners.progress) listener(progress);
                },
                onSession: (value) => {
                  session = value;
                },
                store: storeFor(uploadOptions),
              });
        item.fileId = record.id;
        setState('completed');
        return record;
      } catch (error) {
        if (control.cancelled) {
          setState('cancelled');
          throw fail('CANCELLED');
        }
        setState('failed');
        throw error;
      } finally {
        gate.release();
      }
    })();
    return task;
  }

  async function waitForProcessing(
    fileId: string,
    wait: { timeoutMs?: number; intervalMs?: number } = {},
  ) {
    const timeoutMs = wait.timeoutMs ?? 30_000;
    const intervalMs = wait.intervalMs ?? 25;
    const started = Date.now();
    while (Date.now() - started <= timeoutMs) {
      const response = await request(
        doFetch,
        `${endpoint}/files/${encodeURIComponent(fileId)}`,
        {
          headers: await headers(options.headers),
        },
      );
      if (response.processingState === 'failed') return response;
      const stillReceiving =
        response.processingState === 'none' &&
        (response.uploadState === 'uploading' ||
          response.uploadState === 'authorized');
      if (
        !stillReceiving &&
        (response.processingState === 'ready' ||
          response.processingState === 'none' ||
          response.processingState === 'partially_ready')
      ) {
        return response;
      }
      await delay(intervalMs);
    }
    throw fail('PROCESSING_TIMEOUT');
  }

  async function watchProcessing(
    fileId: string,
    listener: (update: ProcessingUpdate) => void,
    watch: {
      signal?: AbortSignal;
      channel?: 'sse' | 'poll';
      pollMs?: number;
    } = {},
  ): Promise<void> {
    const channel = watch.channel ?? progressChannel;
    const pollMs = watch.pollMs ?? progressPollMs;
    if (channel === 'sse') {
      try {
        await watchSse(fileId, listener, watch.signal);
        return;
      } catch (error) {
        if (watch.signal?.aborted) throw error;
      }
    }
    await watchPoll(fileId, listener, pollMs, watch.signal);
  }

  async function watchSse(
    fileId: string,
    listener: (update: ProcessingUpdate) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const response = await fetchRaw(
      doFetch,
      `${endpoint}/files/${encodeURIComponent(fileId)}/progress`,
      { headers: await headers(options.headers), signal },
    );
    if (!response.ok) throw await errorFrom(response);
    await readEventStream(response, (update) => {
      listener(update);
      if (update.terminal) rememberVersions(fileId, update);
    });
  }

  async function watchPoll(
    fileId: string,
    listener: (update: ProcessingUpdate) => void,
    pollMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    for (;;) {
      if (signal?.aborted) throw fail('CANCELLED');
      const update = (await request(
        doFetch,
        `${endpoint}/files/${encodeURIComponent(fileId)}/progress`,
        {
          headers: {
            ...(await headers(options.headers)),
            accept: 'application/json',
          },
          signal,
        },
      )) as unknown as ProcessingUpdate;
      listener(update);
      if (update.terminal) {
        rememberVersions(fileId, update);
        return;
      }
      await delay(pollMs);
    }
  }

  async function history(): Promise<UploadHistory> {
    const completed: UploadHistoryItem[] = [];
    for (const item of sinceLoad) {
      if (item.status !== 'completed' || !item.fileId) continue;
      const delivery = (await request(
        doFetch,
        `${endpoint}/files/${encodeURIComponent(item.fileId)}/delivery`,
        {
          method: 'POST',
          headers: {
            ...(await headers(options.headers)),
            'content-type': 'application/json',
          },
          body: '{}',
        },
      )) as {
        original?: { url: string };
        variants?: Record<string, { url: string; mimeType: string }>;
      };
      item.originalUrl = delivery.original?.url;
      item.variants = Object.entries(delivery.variants ?? {}).map(
        ([name, variant]) => ({
          name,
          url: variant.url,
          mimeType: variant.mimeType,
        }),
      );
      completed.push({
        ...item,
        variants: item.variants?.map((variant) => ({ ...variant })),
      });
    }
    const inFlight = sinceLoad
      .filter(
        (item) =>
          item.status === 'queued' ||
          item.status === 'uploading' ||
          item.status === 'paused',
      )
      .map((item) => ({ ...item }));
    return {
      inFlight,
      sinceLoad: sinceLoad.map((item) => ({
        ...item,
        variants: item.variants?.map((variant) => ({ ...variant })),
      })),
      completed,
    };
  }

  async function transform(
    fileId: string,
    config: Record<string, unknown>,
    transformOptions: { webhook?: { url: string; secret?: string } } = {},
  ): Promise<{
    launched: true;
    jobId: string;
    fileId: string;
    sourceFileId: string;
    replace: boolean;
  }> {
    return (await request(
      doFetch,
      `${endpoint}/files/${encodeURIComponent(fileId)}/transform`,
      {
        method: 'POST',
        headers: {
          ...(await headers(options.headers)),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          ...config,
          ...(transformOptions.webhook
            ? { webhook: transformOptions.webhook }
            : {}),
        }),
      },
    )) as {
      launched: true;
      jobId: string;
      fileId: string;
      sourceFileId: string;
      replace: boolean;
    };
  }

  async function fromUrl(
    url: string,
    importOptions: {
      webhook?: { url: string; secret?: string };
      preset?: string;
      describe?: boolean;
    } = {},
  ): Promise<{ fileId: string; id: string }> {
    const created = (await request(doFetch, `${endpoint}/files/from-url`, {
      method: 'POST',
      headers: {
        ...(await headers(options.headers)),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        url,
        ...(importOptions.preset ? { preset: importOptions.preset } : {}),
        ...(importOptions.describe !== undefined
          ? { describe: importOptions.describe }
          : {}),
        ...(importOptions.webhook ? { webhook: importOptions.webhook } : {}),
      }),
    })) as { id?: string; info?: { fileId?: string } };
    const fileId = created.info?.fileId ?? created.id;
    if (!fileId) {
      throw fail('INVALID_CONFIG', {
        message: 'The remote import did not return a file id.',
      });
    }
    return { fileId, id: created.id ?? fileId };
  }

  async function pending(): Promise<ResumeRecord[]> {
    const current = options.resumeStore ?? store;
    if (!current?.list) return [];
    const rows = await current.list();
    return rows.filter((row) => !row.endpoint || row.endpoint === endpoint);
  }

  async function uploadDirect(
    file: Blob & { name?: string },
    init: {
      filename?: string;
      mimeType: string;
      mode?: 'single' | 'multipart';
      preset?: string;
      describe?: boolean;
      onProgress?: (progress: UploadProgress) => void;
    },
  ) {
    const created = (await request(doFetch, `${endpoint}/uploads/direct`, {
      method: 'POST',
      headers: {
        ...(await headers(options.headers)),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        filename: init.filename ?? file.name ?? 'upload.bin',
        mimeType: init.mimeType,
        bytes: file.size,
        ...(init.mode ? { mode: init.mode } : {}),
        ...(init.preset ? { preset: init.preset } : {}),
        ...(init.describe !== undefined ? { describe: init.describe } : {}),
      }),
    })) as {
      mode: 'single' | 'multipart';
      uploadId: string;
      fileId: string;
      url?: string;
      headers?: Record<string, string>;
      parts?: Array<{ partNumber: number; url: string }>;
      partSize?: number;
    };
    const report = (bytesUploaded: number) => {
      init.onProgress?.({
        bytesUploaded,
        totalBytes: file.size,
        percentage:
          file.size === 0 ? 100 : Math.round((bytesUploaded / file.size) * 100),
      });
    };
    report(0);
    if (created.mode === 'single') {
      if (!created.url) {
        throw fail('INVALID_CONFIG', {
          message: 'The direct upload has no URL.',
        });
      }
      const put = await doFetch(created.url, {
        method: 'PUT',
        headers: created.headers,
        body: file,
      });
      if (!put.ok) {
        throw fail('STORAGE_UNAVAILABLE', {
          message: `S3 rejected the upload (${put.status}).`,
        });
      }
      report(file.size);
      return request(
        doFetch,
        `${endpoint}/uploads/direct/${created.uploadId}/complete`,
        {
          method: 'POST',
          headers: {
            ...(await headers(options.headers)),
            'content-type': 'application/json',
          },
          body: '{}',
        },
      );
    }
    const partSize = created.partSize ?? file.size;
    const parts = created.parts ?? [];
    const completed: Array<{ partNumber: number; etag: string }> = [];
    let uploaded = 0;
    for (const part of parts) {
      const start = (part.partNumber - 1) * partSize;
      const chunk = file.slice(start, Math.min(file.size, start + partSize));
      const put = await doFetch(part.url, { method: 'PUT', body: chunk });
      if (!put.ok) {
        throw fail('STORAGE_UNAVAILABLE', {
          message: `S3 rejected part ${part.partNumber} (${put.status}).`,
        });
      }
      const etag = put.headers.get('etag');
      if (!etag) {
        throw fail('STORAGE_UNAVAILABLE', {
          message:
            'S3 did not return an ETag. Expose the ETag header in bucket CORS.',
        });
      }
      completed.push({ partNumber: part.partNumber, etag });
      uploaded += chunk.size;
      report(uploaded);
    }
    return request(
      doFetch,
      `${endpoint}/uploads/direct/${created.uploadId}/complete`,
      {
        method: 'POST',
        headers: {
          ...(await headers(options.headers)),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ parts: completed }),
      },
    );
  }

  async function list(query: ListFilesQuery = {}) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === '') continue;
      if (Array.isArray(value)) {
        for (const item of value) params.append(key, item);
      } else params.set(key, String(value));
    }
    const suffix = params.size > 0 ? `?${params.toString()}` : '';
    return request(doFetch, `${endpoint}/files${suffix}`, {
      headers: await headers(options.headers),
    });
  }

  /**
   * Semantic search. A plain string is shorthand for `{ query }`.
   *
   * @experimental Shipped and tested, but excluded from the 1.0 semver stability promise.
   */
  async function semanticSearch(
    input: string | SemanticSearchFilesInput,
  ): Promise<SemanticSearchFilesPage> {
    const body = typeof input === 'string' ? { query: input } : input;
    return (await request(doFetch, `${endpoint}/files/semantic-search`, {
      method: 'POST',
      headers: {
        ...(await headers(options.headers)),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })) as unknown as SemanticSearchFilesPage;
  }

  async function describe(fileId: string) {
    return request(
      doFetch,
      `${endpoint}/files/${encodeURIComponent(fileId)}/describe`,
      {
        method: 'POST',
        headers: await headers(options.headers),
      },
    );
  }

  async function trash(fileId: string) {
    return request(
      doFetch,
      `${endpoint}/files/${encodeURIComponent(fileId)}/trash`,
      {
        method: 'POST',
        headers: await headers(options.headers),
      },
    );
  }

  async function restore(fileId: string) {
    return request(
      doFetch,
      `${endpoint}/files/${encodeURIComponent(fileId)}/restore`,
      {
        method: 'POST',
        headers: await headers(options.headers),
      },
    );
  }

  async function purge(fileId: string) {
    return request(
      doFetch,
      `${endpoint}/files/${encodeURIComponent(fileId)}/purge`,
      {
        method: 'POST',
        headers: await headers(options.headers),
      },
    );
  }

  function queryString(
    query: Record<string, string | number | undefined>,
  ): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined) continue;
      params.set(key, String(value));
    }
    const text = params.toString();
    return text.length > 0 ? `?${text}` : '';
  }

  async function sendJson(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    return request(doFetch, `${endpoint}${path}`, {
      method,
      headers: {
        ...(await headers(options.headers)),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  async function createFolder(input: {
    name: string;
    parentId?: string | null;
  }): Promise<FolderRecord> {
    return (await sendJson('POST', '/folders', {
      name: input.name,
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
    })) as unknown as FolderRecord;
  }

  async function listFolders(
    query: ListFoldersQuery,
  ): Promise<Page<FolderRecord>> {
    return (await request(
      doFetch,
      `${endpoint}/folders${queryString({
        parent: query.parent,
        limit: query.limit,
        cursor: query.cursor,
        trashed: query.trashed,
      })}`,
      { headers: await headers(options.headers) },
    )) as unknown as Page<FolderRecord>;
  }

  async function renameFolder(
    folderId: string,
    input: { name: string },
  ): Promise<FolderRecord> {
    return (await sendJson(
      'PATCH',
      `/folders/${encodeURIComponent(folderId)}`,
      { name: input.name },
    )) as unknown as FolderRecord;
  }

  async function moveFolder(
    folderId: string,
    input: { parentId: string | null },
  ): Promise<FolderRecord> {
    return (await sendJson(
      'PATCH',
      `/folders/${encodeURIComponent(folderId)}/parent`,
      { parentId: input.parentId },
    )) as unknown as FolderRecord;
  }

  async function deleteFolder(folderId: string): Promise<DeleteFolderResult> {
    return (await sendJson(
      'DELETE',
      `/folders/${encodeURIComponent(folderId)}`,
    )) as unknown as DeleteFolderResult;
  }

  async function trashFolder(folderId: string): Promise<FolderRecord> {
    return (await sendJson(
      'POST',
      `/folders/${encodeURIComponent(folderId)}/trash`,
    )) as unknown as FolderRecord;
  }

  async function restoreFolder(folderId: string): Promise<FolderRecord> {
    return (await sendJson(
      'POST',
      `/folders/${encodeURIComponent(folderId)}/restore`,
    )) as unknown as FolderRecord;
  }

  async function listFolderContents(
    query: ListFolderContentsQuery = {},
  ): Promise<FolderContents> {
    return (await request(
      doFetch,
      `${endpoint}/folders/contents${queryString({
        parent: query.parent,
        page: query.page,
        limit: query.limit,
      })}`,
      { headers: await headers(options.headers) },
    )) as unknown as FolderContents;
  }

  async function moveFile(
    fileId: string,
    input: { parentId: string | null },
  ): Promise<FileRecord> {
    return (await sendJson(
      'PATCH',
      `/files/${encodeURIComponent(fileId)}/parent`,
      { parentId: input.parentId },
    )) as unknown as FileRecord;
  }

  async function setFocus(
    fileId: string,
    point: { x: number; y: number } | null,
  ): Promise<FileRecord> {
    return (await sendJson(
      'PUT',
      `/files/${encodeURIComponent(fileId)}/focus`,
      point,
    )) as unknown as FileRecord;
  }

  async function renameFile(
    fileId: string,
    input: { name: string },
  ): Promise<FileRecord> {
    return (await sendJson(
      'PATCH',
      `/files/${encodeURIComponent(fileId)}/name`,
      { name: input.name },
    )) as unknown as FileRecord;
  }

  /** `GET /usage` — tenant (or owner) storage usage and quota. */
  async function getBulk(bulkId: string): Promise<BulkResult> {
    return (await request(
      doFetch,
      `${endpoint}/bulk/${encodeURIComponent(bulkId)}`,
      {
        method: 'GET',
        headers: await headers(options.headers),
      },
    )) as unknown as BulkResult;
  }

  async function bulk(input: BulkInput): Promise<BulkResult | BulkJobRef> {
    const segment =
      input.operation === 'libraryHidden' ? 'library-hidden' : input.operation;
    const { operation: _op, ...body } = input;
    return (await request(doFetch, `${endpoint}/files/bulk/${segment}`, {
      method: 'POST',
      headers: {
        ...(await headers(options.headers)),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })) as unknown as BulkResult | BulkJobRef;
  }

  async function createArchive(
    body: ArchiveCreateInput,
  ): Promise<ArchiveGrant> {
    return (await request(doFetch, `${endpoint}/files/archive`, {
      method: 'POST',
      headers: {
        ...(await headers(options.headers)),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })) as unknown as ArchiveGrant;
  }

  async function getArchive(archiveId: string): Promise<ArchiveStatusReport> {
    return (await request(
      doFetch,
      `${endpoint}/archives/${encodeURIComponent(archiveId)}`,
      {
        method: 'GET',
        headers: await headers(options.headers),
      },
    )) as unknown as ArchiveStatusReport;
  }

  /**
   * Mint a ZIP archive URL and start a browser download (no in-memory ZIP fetch).
   */
  async function downloadArchive(
    body: ArchiveCreateInput,
    clickOptions?: { target?: '_blank' | '_self' },
  ): Promise<ArchiveGrant> {
    const grant = await createArchive(body);
    type Anchor = {
      href: string;
      download: string;
      rel: string;
      target: string;
      style: { display: string };
      click: () => void;
      remove: () => void;
    };
    const doc = (
      globalThis as {
        document?: {
          createElement: (tag: string) => Anchor;
          body: { append: (node: Anchor) => void };
        };
      }
    ).document;
    if (!doc) {
      throw fail('INVALID_CONFIG', {
        message: 'downloadArchive requires a browser document.',
      });
    }
    const anchor = doc.createElement('a');
    anchor.href = grant.url;
    anchor.download = grant.filename;
    anchor.rel = 'noopener';
    anchor.target = clickOptions?.target ?? '_self';
    anchor.style.display = 'none';
    doc.body.append(anchor);
    anchor.click();
    anchor.remove();
    return grant;
  }

  async function getUsage(opts: GetUsageOptions = {}): Promise<UsageReport> {
    const params = new URLSearchParams();
    if (opts.ownerId) params.set('ownerId', opts.ownerId);
    if (opts.fresh) params.set('fresh', 'true');
    const query = params.toString();
    const body = await request(
      doFetch,
      `${endpoint}/usage${query ? `?${query}` : ''}`,
      {
        method: 'GET',
        headers: await headers(options.headers),
      },
    );
    return body as unknown as UsageReport;
  }

  async function fetchSigned(url: string, init?: RequestInit) {
    const response = await doFetch(url, init);
    if (!response.ok) {
      throw fail('DELIVERY_NOT_FOUND', {
        message: `The signed URL returned ${response.status}.`,
      });
    }
    return response;
  }

  return {
    endpoint,
    upload,
    uploadDirect,
    fetchSigned,
    list,
    semanticSearch,
    describe,
    trash,
    restore,
    purge,
    createFolder,
    listFolders,
    renameFolder,
    moveFolder,
    deleteFolder,
    trashFolder,
    restoreFolder,
    listFolderContents,
    moveFile,
    renameFile,
    setFocus,
    getBulk,
    bulk,
    createArchive,
    getArchive,
    downloadArchive,
    getUsage,
    fromUrl,
    transform,
    waitForProcessing,
    watchProcessing,
    history,
    pending,
  };
}

interface RunContext {
  endpoint: string;
  doFetch: typeof fetch;
  headers: UploadClientOptions['headers'];
  partConcurrency: number;
  maxAttempts: number;
  baseDelayMs: number;
  computeChecksum: boolean;
  control: { paused: boolean; cancelled: boolean };
  setAbort: (controller: AbortController | undefined) => void;
  onProgress: (progress: UploadProgress) => void;
  onSession: (session: SessionResponse) => void;
  store: ResumeStore | undefined;
}

async function runUpload(
  file: File,
  uploadOptions: UploadOptions,
  ctx: RunContext,
): Promise<UploadedFile> {
  const prepared = await withOptionalChecksum(file, uploadOptions, ctx);
  const key = resumeKey(ctx.endpoint, fingerprint(file));
  const existing = ctx.store ? await ctx.store.get(key) : undefined;
  let session = existing
    ? await reloadSession(existing, file, prepared, ctx)
    : undefined;
  if (!session) {
    const created = await createSession(
      file,
      prepared,
      ctx,
      existing?.idempotencyKey,
    );
    if (created.deduplicated) {
      return created.file;
    }
    session = created.session;
  }
  ctx.onSession(session);
  if (session.status === 'verified') return readFile(ctx, session.fileId);
  const pending = missingParts(session);
  const etags: Array<{ partNumber: number; etag: string }> = [];
  let uploadedBytes = uploadedByteCount(session, file.size);
  ctx.onProgress(progress(uploadedBytes, file.size));
  let cursor = 0;
  const workerCount = Math.min(
    ctx.partConcurrency,
    Math.max(pending.length, 1),
  );
  const failures: unknown[] = [];
  await Promise.all(
    Array.from({ length: pending.length === 0 ? 0 : workerCount }, async () => {
      while (failures.length === 0) {
        const partNumber = pending[cursor];
        cursor += 1;
        if (partNumber === undefined) return;
        await waitIfPaused(ctx);
        const etag = await sendPart(
          file,
          session as SessionResponse,
          partNumber,
          ctx,
        );
        etags.push({ partNumber, etag });
        uploadedBytes += partBytes(
          file.size,
          (session as SessionResponse).partSize,
          partNumber,
          (session as SessionResponse).partCount,
        );
        (session as SessionResponse).uploadedParts.push(partNumber);
        if (ctx.store)
          await ctx.store.set(
            key,
            persistable(
              session as SessionResponse,
              file,
              uploadOptions,
              ctx.endpoint,
            ),
          );
        ctx.onProgress(progress(Math.min(uploadedBytes, file.size), file.size));
      }
    }),
  ).catch((error) => {
    failures.push(error);
  });
  const failure = failures[0];
  if (failure) throw failure;
  const completed = await request(ctx.doFetch, session.completeUrl, {
    method: 'POST',
    headers: {
      ...(await headers(ctx.headers)),
      'content-type': 'application/json',
    },
    body: JSON.stringify({ checksum: uploadOptions.checksum, parts: etags }),
  });
  const fileRecord = (completed.file ?? completed) as UploadedFile;
  if (ctx.store) await ctx.store.delete(key);
  return fileRecord;
}

async function reloadSession(
  existing: ResumeRecord,
  file: File,
  uploadOptions: UploadOptions,
  ctx: RunContext,
): Promise<SessionResponse | undefined> {
  const response = await fetchRaw(
    ctx.doFetch,
    `${ctx.endpoint}/uploads/${existing.uploadId}`,
    {
      headers: await headers(ctx.headers),
    },
  );
  if (response.status === 404 || response.status === 410) {
    if (ctx.store)
      await ctx.store.delete(resumeKey(ctx.endpoint, fingerprint(file)));
    throw await errorFrom(response);
  }
  if (!response.ok) throw await errorFrom(response);
  const session = (await response.json()) as SessionResponse;
  if (
    session.status === 'expired' ||
    Date.parse(session.expiresAt) <= Date.now()
  ) {
    throw fail('UPLOAD_EXPIRED');
  }
  session.partUrlTemplate = existing.partUrlTemplate;
  session.completeUrl = existing.completeUrl;
  session.idempotencyKey = existing.idempotencyKey;
  session.uploadedParts = session.receivedParts.map((part) => part.partNumber);
  void uploadOptions;
  return session;
}

type CreateSessionResult =
  | { deduplicated: true; file: UploadedFile }
  | { deduplicated: false; session: SessionResponse };

async function withOptionalChecksum(
  file: File,
  uploadOptions: UploadOptions,
  ctx: RunContext,
): Promise<UploadOptions> {
  if (!ctx.computeChecksum || uploadOptions.checksum) return uploadOptions;
  const checksum = await sha256HexFromBlob(file, {
    onProgress: (hashed, total) => {
      ctx.onProgress(progress(hashed, total));
    },
  });
  return { ...uploadOptions, checksum };
}

async function createSession(
  file: File,
  uploadOptions: UploadOptions,
  ctx: RunContext,
  previousKey: string | undefined,
): Promise<CreateSessionResult> {
  const idempotencyKey = previousKey ?? `idem_${fingerprint(file)}`;
  const created = (await request(ctx.doFetch, `${ctx.endpoint}/uploads`, {
    method: 'POST',
    headers: {
      ...(await headers(ctx.headers)),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      filename: file.name,
      mimeType: file.type || 'application/octet-stream',
      bytes: file.size,
      idempotencyKey,
      ...(uploadOptions.preset ? { preset: uploadOptions.preset } : {}),
      ...(uploadOptions.metadata ? { metadata: uploadOptions.metadata } : {}),
      ...(uploadOptions.checksum ? { checksum: uploadOptions.checksum } : {}),
      ...(uploadOptions.onDuplicate
        ? { onDuplicate: uploadOptions.onDuplicate }
        : {}),
      ...(uploadOptions.describe !== undefined
        ? { describe: uploadOptions.describe }
        : {}),
      ...(uploadOptions.webhook ? { webhook: uploadOptions.webhook } : {}),
    }),
  })) as unknown as SessionResponse & {
    deduplicated?: boolean;
    file?: UploadedFile;
  };
  if (created.deduplicated === true && created.file) {
    return { deduplicated: true, file: created.file };
  }
  const session = created as SessionResponse;
  session.idempotencyKey = idempotencyKey;
  session.uploadedParts =
    session.receivedParts?.map((part) => part.partNumber) ?? [];
  if (ctx.store)
    await ctx.store.set(
      resumeKey(ctx.endpoint, fingerprint(file)),
      persistable(session, file, uploadOptions, ctx.endpoint),
    );
  return { deduplicated: false, session };
}

async function sendPart(
  file: File,
  session: SessionResponse,
  partNumber: number,
  ctx: RunContext,
): Promise<string> {
  const start = (partNumber - 1) * session.partSize;
  const end = Math.min(start + session.partSize, file.size);
  const chunk = file.slice(start, end);
  const url =
    session.partUrls?.[String(partNumber)] ??
    session.partUrlTemplate.replace('{partNumber}', String(partNumber));
  let attempt = 0;
  while (attempt < ctx.maxAttempts) {
    await waitIfPaused(ctx);
    const controller = new AbortController();
    ctx.setAbort(controller);
    try {
      const response = await fetchRaw(ctx.doFetch, url, {
        method: 'PUT',
        headers: await headers(ctx.headers),
        body: chunk,
        signal: controller.signal,
      });
      if (!response.ok) throw await errorFrom(response);
      let etag = response.headers.get('etag') ?? '';
      if (!etag) {
        const body = (await response.json().catch(() => ({}))) as {
          etag?: string;
        };
        etag = body.etag ?? '';
      }
      if (!etag) throw fail('UPLOAD_PART_MISSING');
      ctx.setAbort(undefined);
      return etag;
    } catch (error) {
      ctx.setAbort(undefined);
      if (ctx.control.cancelled) throw fail('CANCELLED');
      if (
        ctx.control.paused ||
        (error instanceof DOMException && error.name === 'AbortError')
      ) {
        await waitIfPaused(ctx);
        continue;
      }
      if (error instanceof FileSdkError && !error.retryable) throw error;
      attempt += 1;
      if (attempt >= ctx.maxAttempts) throw error;
      await delay(ctx.baseDelayMs * attempt);
    }
  }
  throw fail('UPLOAD_PART_MISSING');
}

async function readFile(
  ctx: RunContext,
  fileId: string,
): Promise<UploadedFile> {
  return request(
    ctx.doFetch,
    `${ctx.endpoint}/files/${encodeURIComponent(fileId)}`,
    {
      headers: await headers(ctx.headers),
    },
  ) as unknown as Promise<UploadedFile>;
}

function persistable(
  session: SessionResponse,
  file: File,
  uploadOptions: UploadOptions,
  endpoint: string,
): ResumeRecord {
  const mode = uploadOptions.resume?.persistBlob ?? 'auto';
  const maxBytes = uploadOptions.resume?.maxPersistedBytes ?? 32 * 1024 * 1024;
  const keepBlob =
    mode === 'always' || (mode === 'auto' && file.size <= maxBytes);
  return {
    fingerprint: fingerprint(file),
    endpoint,
    filename: file.name,
    uploadId: session.id ?? session.uploadId,
    fileId: session.fileId,
    idempotencyKey: session.idempotencyKey,
    partSize: session.partSize,
    partCount: session.partCount,
    uploadedParts: [...(session.uploadedParts ?? [])],
    partUrlTemplate: session.partUrlTemplate,
    completeUrl: session.completeUrl,
    expiresAt: session.expiresAt,
    ...(keepBlob ? { blob: file } : {}),
  };
}

function missingParts(session: SessionResponse): number[] {
  const have = new Set(
    session.uploadedParts ??
      session.receivedParts?.map((part) => part.partNumber) ??
      [],
  );
  const parts: number[] = [];
  for (let part = 1; part <= session.partCount; part += 1)
    if (!have.has(part)) parts.push(part);
  return parts;
}

function uploadedByteCount(session: SessionResponse, total: number): number {
  return (session.uploadedParts ?? []).reduce(
    (sum, part) =>
      sum + partBytes(total, session.partSize, part, session.partCount),
    0,
  );
}

function partBytes(
  total: number,
  partSize: number,
  partNumber: number,
  partCount: number,
): number {
  if (partNumber === partCount) return total - partSize * (partCount - 1);
  return partSize;
}

function progress(bytesUploaded: number, totalBytes: number): UploadProgress {
  return {
    bytesUploaded,
    totalBytes,
    percentage:
      totalBytes === 0 ? 0 : Math.round((bytesUploaded / totalBytes) * 100),
  };
}

function fingerprint(file: File): string {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

async function waitIfPaused(ctx: RunContext): Promise<void> {
  while (ctx.control.paused && !ctx.control.cancelled) await delay(15);
  if (ctx.control.cancelled) throw fail('CANCELLED');
}

async function headers(
  source: UploadClientOptions['headers'],
): Promise<Record<string, string>> {
  const resolved = typeof source === 'function' ? await source() : source;
  const output: Record<string, string> = {};
  new Headers(resolved).forEach((value, key) => {
    output[key] = value;
  });
  return output;
}

async function request(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit = {},
): Promise<Record<string, unknown>> {
  const response = await fetchRaw(doFetch, url, init);
  if (!response.ok) throw await errorFrom(response);
  if (response.status === 204) return {};
  const text = await response.text();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

async function fetchRaw(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  try {
    return await doFetch(url, init);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError')
      throw error;
    throw fail('STORAGE_UNAVAILABLE', {
      message:
        error instanceof Error ? error.message : 'The upload request failed.',
    });
  }
}

async function errorFrom(response: Response): Promise<FileSdkError> {
  let body: { code?: string; message?: string };
  try {
    body = (await response.json()) as { code?: string; message?: string };
  } catch {
    body = {};
  }
  const code =
    body.code && ERROR_CODES.includes(body.code as ErrorCode)
      ? (body.code as ErrorCode)
      : 'INVALID_CONFIG';
  return fail(code, { message: body.message });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createGate(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return {
    async acquire() {
      if (active >= max)
        await new Promise<void>((resolve) => waiting.push(resolve));
      active += 1;
    },
    release() {
      active -= 1;
      waiting.shift()?.();
    },
  };
}

export type UploadClient = ReturnType<typeof createUploadClient>;
