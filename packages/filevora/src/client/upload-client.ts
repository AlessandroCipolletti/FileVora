import { FileSdkError, fail } from '../errors/error.js';
import { sha256HexFromBlob } from './sha256.js';
import { type ProcessingUpdate } from './progress-stream.js';
import {
  createIndexedDbResumeStore,
  createMemoryResumeStore,
  resumeKey,
  type ResumeRecord,
  type ResumeStore,
} from './resume-store.js';
import { createClientMethods } from './upload-api.js';
import { delay, errorFrom, fetchRaw, headers, request } from './upload-http.js';
import type {
  UploadClientOptions,
  UploadHistoryItem,
  UploadOptions,
  UploadProgress,
  UploadState,
  UploadTask,
  UploadedFile,
} from './upload-types.js';

export type {
  UploadProgress,
  UploadState,
  UploadClientOptions,
  ListFilesQuery,
  ListFoldersQuery,
  ListFolderContentsQuery,
  UploadOptions,
  HistoryVariant,
  UploadHistoryItem,
  UploadHistory,
  UploadTask,
  UploadedFile,
} from './upload-types.js';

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

  const methods = createClientMethods({
    endpoint,
    doFetch,
    options,
    rememberVersions,
    sinceLoad,
    progressChannel,
    progressPollMs,
    getStore: () => store,
  });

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
            ? ((await methods.uploadDirect(file, {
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

  return {
    endpoint,
    upload,
    uploadDirect: methods.uploadDirect,
    fetchSigned: methods.fetchSigned,
    list: methods.list,
    semanticSearch: methods.semanticSearch,
    describe: methods.describe,
    trash: methods.trash,
    restore: methods.restore,
    purge: methods.purge,
    createFolder: methods.createFolder,
    listFolders: methods.listFolders,
    renameFolder: methods.renameFolder,
    moveFolder: methods.moveFolder,
    deleteFolder: methods.deleteFolder,
    trashFolder: methods.trashFolder,
    restoreFolder: methods.restoreFolder,
    listFolderContents: methods.listFolderContents,
    moveFile: methods.moveFile,
    renameFile: methods.renameFile,
    setFocus: methods.setFocus,
    getBulk: methods.getBulk,
    bulk: methods.bulk,
    createArchive: methods.createArchive,
    getArchive: methods.getArchive,
    downloadArchive: methods.downloadArchive,
    getUsage: methods.getUsage,
    fromUrl: methods.fromUrl,
    transform: methods.transform,
    waitForProcessing: methods.waitForProcessing,
    watchProcessing: methods.watchProcessing,
    history: methods.history,
    pending: methods.pending,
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
