import { Readable } from 'node:stream';
import { fail } from '../errors/error.js';
import type { Sql } from '../metadata/sqlite.js';
import type { RequestContext } from '../server/request-context.js';
import type { StorageDriver } from '../types/index.js';
import { verifyArchiveToken } from '../security/archive-token.js';
import { isArchiveFileReadable } from './authorize.js';
import { loadPlaceholdersByContentIds } from '../placeholders/store.js';
import type { Placeholder } from '../placeholders/types.js';
import { buildArchiveManifest, manifestJsonBytes } from './manifest.js';
import {
  getArchiveRow,
  parseArchiveItems,
  parseArchiveSkipped,
} from './store.js';
import { createZipStream, type ZipStreamEntry } from './zip-writer.js';
import {
  loadMintFileRow,
  recordFromMintRow,
  resolveArchiveEntry,
} from './resolve.js';
import type { ArchiveItem, ArchiveSkipped } from '../types/index.js';
import type { ArchiveStreamLimiter } from './stream-limit.js';

export interface OpenedArchiveStream {
  stream: Readable;
  contentLength: number;
  filename: string;
  fileCount: number;
  tenantId: string;
  abort: (reason?: Error) => void;
}

function expiresMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function revalidateItems(input: {
  sql: Sql;
  tenantId: string;
  principalCtx: RequestContext;
  storedItems: ArchiveItem[];
  mintSkipped: ArchiveSkipped[];
  placeholdersEnabled?: boolean;
}): Promise<{
  entries: Array<{
    item: ArchiveItem;
    mime: string;
    sha256: string | null;
    textUtf8?: string;
    createdAt: string;
    placeholder?: Placeholder | null;
  }>;
  skipped: ArchiveSkipped[];
  fileIds: string[];
}> {
  const skipped = [...input.mintSkipped];
  const entries: Array<{
    item: ArchiveItem;
    mime: string;
    sha256: string | null;
    textUtf8?: string;
    createdAt: string;
    placeholder?: Placeholder | null;
  }> = [];
  const contentIds: Array<string | null | undefined> = [];
  const fileIds: string[] = [];
  for (const stored of input.storedItems) {
    const row = await loadMintFileRow(input.sql, input.tenantId, stored.fileId);
    if (!row) {
      skipped.push({
        fileId: stored.fileId,
        reason: 'removed since mint',
        errorCode: 'FILE_NOT_FOUND',
      });
      continue;
    }
    if (row.trashed_at) {
      skipped.push({
        fileId: stored.fileId,
        reason: 'file is in trash',
        errorCode: 'FILE_NOT_FOUND',
      });
      continue;
    }
    const record = recordFromMintRow(row);
    const allowed = await isArchiveFileReadable(input.principalCtx, record);
    if (!allowed) {
      skipped.push({
        fileId: stored.fileId,
        reason: 'not authorized',
        errorCode: 'FORBIDDEN',
      });
      continue;
    }
    const resolved = await resolveArchiveEntry(input.sql, row, {
      version: stored.version,
      strictVersion: true,
      entryName: stored.entryName,
    });
    if ('reason' in resolved) {
      skipped.push(resolved);
      continue;
    }
    if (
      resolved.item.storageKey !== stored.storageKey ||
      resolved.item.bytes !== stored.bytes
    ) {
      skipped.push({
        fileId: stored.fileId,
        reason: 'object changed since mint',
        errorCode: 'NOT_FOUND',
      });
      continue;
    }
    entries.push(resolved);
    contentIds.push(row.content_id);
    fileIds.push(stored.fileId);
  }
  if (input.placeholdersEnabled) {
    const byContent = await loadPlaceholdersByContentIds(
      input.sql,
      contentIds.filter((id): id is string => Boolean(id)),
    );
    for (let index = 0; index < entries.length; index += 1) {
      const contentId = contentIds[index];
      const entry = entries[index];
      if (!entry || !contentId || !byContent.has(contentId)) continue;
      entry.placeholder = byContent.get(contentId) ?? null;
    }
  }
  return { entries, skipped, fileIds };
}

function objectEntrySource(
  storage: StorageDriver,
  key: string,
  size: number,
): () => Readable {
  return () => {
    const output = new Readable({ read() {} });
    void (async () => {
      try {
        const web = await storage.getObject(key);
        const body = Readable.fromWeb(
          web as import('node:stream/web').ReadableStream,
        );
        let written = 0;
        for await (const chunk of body) {
          written += Buffer.isBuffer(chunk) ? chunk.length : chunk.byteLength;
          if (!output.push(chunk)) {
            await new Promise<void>((resolve) => output.once('drain', resolve));
          }
        }
        if (written !== size) {
          throw new Error(
            `Archive object ${key}: expected ${size} bytes, read ${written}`,
          );
        }
        output.push(null);
      } catch (error) {
        output.destroy(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    })();
    return output;
  };
}

function zipEntriesFromResolved(
  storage: StorageDriver,
  entries: Array<{
    item: ArchiveItem;
    mime: string;
    sha256: string | null;
    textUtf8?: string;
    createdAt: string;
  }>,
): ZipStreamEntry[] {
  return entries.map((entry) => {
    const modifiedAt = entry.createdAt ? new Date(entry.createdAt) : undefined;
    const stamp =
      modifiedAt && Number.isFinite(modifiedAt.getTime())
        ? modifiedAt
        : undefined;
    if (entry.textUtf8 !== undefined) {
      const body = Buffer.from(entry.textUtf8, 'utf8');
      return {
        name: entry.item.entryName,
        size: entry.item.bytes,
        modifiedAt: stamp,
        source: () => Readable.from(body),
      };
    }
    return {
      name: entry.item.entryName,
      size: entry.item.bytes,
      modifiedAt: stamp,
      source: objectEntrySource(
        storage,
        entry.item.storageKey,
        entry.item.bytes,
      ),
    };
  });
}

export async function openArchiveZipStream(input: {
  token: string;
  signingSecrets: string[];
  sql: Sql;
  storage: StorageDriver;
  limiter: ArchiveStreamLimiter;
  principalFromRow: (tenantId: string, principalId: string) => RequestContext;
  touchFileAccess: (fileId: string) => Promise<void>;
  placeholdersEnabled?: boolean;
  signal?: AbortSignal;
}): Promise<OpenedArchiveStream> {
  const claims = verifyArchiveToken(input.token, input.signingSecrets);
  const row = await getArchiveRow(input.sql, claims.archiveId);
  if (!row) {
    throw fail('DELIVERY_NOT_FOUND', { message: 'Archive not found.' });
  }
  if (row.status !== 'active') {
    throw fail('DELIVERY_REVOKED', { message: 'Archive is no longer active.' });
  }
  if (expiresMs(row.expires_at) < Date.now()) {
    throw fail('DELIVERY_EXPIRED', { message: 'Archive has expired.' });
  }
  const lease = await input.limiter.acquire(row.tenant_id);
  const storedItems = parseArchiveItems(row.items_json);
  const mintSkipped = parseArchiveSkipped(row.skipped_json);
  const principalCtx = input.principalFromRow(row.tenant_id, row.principal_id);
  const revalidated = await revalidateItems({
    sql: input.sql,
    tenantId: row.tenant_id,
    principalCtx,
    storedItems,
    mintSkipped,
    placeholdersEnabled: input.placeholdersEnabled,
  });
  if (revalidated.entries.length === 0) {
    await lease.release();
    throw fail('DELIVERY_REVOKED', {
      message: 'Archive has no readable files after revalidation.',
    });
  }
  const fixedEntries = zipEntriesFromResolved(
    input.storage,
    revalidated.entries,
  );
  if (row.manifest_included !== 0) {
    const manifest = buildArchiveManifest({
      archiveId: row.id,
      createdAt: row.created_at,
      entries: revalidated.entries.map((entry) => ({
        item: entry.item,
        mime: entry.mime,
        sha256: entry.sha256,
        ...(entry.placeholder !== undefined
          ? { placeholder: entry.placeholder }
          : {}),
      })),
      skipped: revalidated.skipped,
    });
    const bytes = manifestJsonBytes(manifest);
    fixedEntries.push({
      name: 'manifest.json',
      size: bytes.length,
      source: () => Readable.from(bytes),
    });
  }

  const touched = new Set<string>();
  for (const fileId of revalidated.fileIds) {
    if (touched.has(fileId)) continue;
    touched.add(fileId);
    await input.touchFileAccess(fileId);
  }

  const { stream, contentLength, abort } = createZipStream(fixedEntries, {
    beforeEntry: async (index) => {
      if (index >= revalidated.entries.length) return;
      const stored = revalidated.entries[index]!.item;
      const fileRow = await loadMintFileRow(
        input.sql,
        row.tenant_id,
        stored.fileId,
      );
      if (!fileRow || fileRow.trashed_at) {
        throw fail('DELIVERY_REVOKED', {
          message: 'Archive entry was revoked during download.',
        });
      }
      const record = recordFromMintRow(fileRow);
      const allowed = await isArchiveFileReadable(principalCtx, record);
      if (!allowed) {
        throw fail('DELIVERY_REVOKED', {
          message: 'Archive entry was revoked during download.',
        });
      }
    },
  });
  let finished = false;
  const release = async () => {
    if (finished) return;
    finished = true;
    await lease.release();
  };
  stream.on('close', () => void release());
  stream.on('error', () => void release());

  const abortAll = (reason?: Error) => {
    abort(reason);
    void release();
  };
  if (input.signal) {
    if (input.signal.aborted) {
      abortAll(
        input.signal.reason instanceof Error
          ? input.signal.reason
          : new Error('Archive stream aborted'),
      );
    } else {
      input.signal.addEventListener(
        'abort',
        () => {
          abortAll(
            input.signal!.reason instanceof Error
              ? input.signal!.reason
              : new Error('Archive stream aborted'),
          );
        },
        { once: true },
      );
    }
  }

  return {
    stream,
    contentLength,
    filename: row.filename,
    fileCount: revalidated.entries.length,
    tenantId: row.tenant_id,
    abort: abortAll,
  };
}
