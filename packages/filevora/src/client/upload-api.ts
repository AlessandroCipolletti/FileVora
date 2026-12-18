import { fail } from '../errors/error.js';
import type {
  ArchiveCreateInput,
  ArchiveGrant,
  ArchiveStatusReport,
  BulkInput,
  BulkJobRef,
  BulkResult,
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
import { readEventStream, type ProcessingUpdate } from './progress-stream.js';
import type { ResumeRecord, ResumeStore } from './resume-store.js';
import { delay, errorFrom, fetchRaw, headers, request } from './upload-http.js';
import type {
  ListFilesQuery,
  ListFolderContentsQuery,
  ListFoldersQuery,
  UploadClientOptions,
  UploadHistory,
  UploadHistoryItem,
  UploadProgress,
} from './upload-types.js';

export function createClientMethods(deps: {
  endpoint: string;
  doFetch: typeof fetch;
  options: UploadClientOptions;
  rememberVersions: (fileId: string, update: ProcessingUpdate) => void;
  sinceLoad: UploadHistoryItem[];
  progressChannel: 'sse' | 'poll';
  progressPollMs: number;
  getStore: () => ResumeStore | undefined;
}) {
  const {
    endpoint,
    doFetch,
    options,
    rememberVersions,
    sinceLoad,
    progressChannel,
    progressPollMs,
    getStore,
  } = deps;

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
    const current = options.resumeStore ?? getStore();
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
    waitForProcessing,
    watchProcessing,
    history,
    transform,
    fromUrl,
    pending,
    uploadDirect,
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
    setFocus,
    renameFile,
    getBulk,
    bulk,
    createArchive,
    getArchive,
    downloadArchive,
    getUsage,
    fetchSigned,
  };
}
