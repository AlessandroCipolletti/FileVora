import type { ResolvedConfig } from '../config/load.js';
import { fail } from '../errors/error.js';
import { createId } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import type { RequestContext } from '../server/request-context.js';
import { archiveContentPath } from '../security/archive-token.js';
import { deliveryExpiry } from '../security/delivery.js';
import { computeContentLength } from './zip-writer.js';
import {
  assertArchiveOperationAuthorized,
  deniedArchiveItems,
} from './authorize.js';
import { loadPlaceholdersByContentIds } from '../placeholders/store.js';
import type { Placeholder } from '../placeholders/types.js';
import { buildArchiveManifest, manifestJsonBytes } from './manifest.js';
import { resolveArchiveSelection } from './selection.js';
import { insertArchive } from './store.js';
import {
  buildEntryNamesForRows,
  loadMintFileRow,
  recordFromMintRow,
  resolveArchiveEntry,
  sanitizeArchiveFilename,
} from './resolve.js';
import type { BulkListIdsPage } from '../bulk/selection.js';
import type {
  ArchiveCreateInput,
  ArchiveGrant,
  ArchiveItem,
  ArchiveMode,
  ArchiveSkipped,
} from '../types/index.js';
import { Readable } from 'node:stream';
import { newArchiveJobId } from './async.js';

function assertArchiveBytesLimit(
  config: ResolvedConfig,
  fileCount: number,
  totalBytes: number,
): void {
  if (fileCount > config.archive.maxFiles) {
    throw fail('ARCHIVE_TOO_LARGE', {
      context: {
        maxFiles: config.archive.maxFiles,
        received: fileCount,
      },
    });
  }
  if (totalBytes > config.archive.maxBytes) {
    throw fail('ARCHIVE_TOO_LARGE', {
      context: {
        maxBytes: config.archive.maxBytes,
        received: totalBytes,
      },
    });
  }
}

function manifestZipSize(manifestBytes: Buffer): number {
  return computeContentLength([
    {
      name: 'manifest.json',
      size: manifestBytes.length,
      source: () => Readable.from(manifestBytes),
    },
  ]);
}

export async function mintArchiveGrant(input: {
  config: ResolvedConfig;
  sql: Sql;
  ctx: RequestContext;
  body: ArchiveCreateInput;
  listIds: BulkListIdsPage;
  signingSecret: string;
  baseUrl: string;
  dispatchPrepareJob?: (job: {
    archiveId: string;
    jobId: string;
  }) => Promise<void>;
  preparedGrantUrl?: (archiveId: string) => Promise<string | undefined>;
}): Promise<ArchiveGrant> {
  const mode: ArchiveMode = input.body.mode ?? 'stream';
  if (mode !== 'stream' && mode !== 'prepared') {
    throw fail('INVALID_CONFIG', { message: 'Unknown archive mode.' });
  }
  await assertArchiveOperationAuthorized(input.ctx, 'archive.create');
  const selection = await resolveArchiveSelection(input.body, {
    config: input.config,
    listIds: input.listIds,
  });
  const rowsForNames = [];
  for (const fileId of selection.fileIds) {
    const row = await loadMintFileRow(
      input.sql,
      input.ctx.principal.tenantId,
      fileId,
    );
    if (row) rowsForNames.push(row);
  }
  const entryNames = buildEntryNamesForRows(rowsForNames, {
    naming: input.body.naming,
    folders: input.body.folders,
  });
  const nameById = new Map(
    rowsForNames.map((row, index) => [row.id, entryNames[index]!]),
  );
  const denied = await deniedArchiveItems(
    input.ctx,
    selection.fileIds,
    async (fileId) => {
      const row = await loadMintFileRow(
        input.sql,
        input.ctx.principal.tenantId,
        fileId,
      );
      return row ? recordFromMintRow(row) : undefined;
    },
  );
  const skipped: ArchiveSkipped[] = [];
  const items: ArchiveItem[] = [];
  const manifestEntries: Array<{
    item: ArchiveItem;
    mime: string;
    sha256: string | null;
    placeholder?: Placeholder | null;
  }> = [];
  const manifestContentIds: Array<string | null | undefined> = [];
  let totalBytes = 0;
  for (const fileId of selection.fileIds) {
    if (denied.has(fileId)) {
      skipped.push({
        fileId,
        reason: 'not authorized',
        errorCode: 'FORBIDDEN',
      });
      continue;
    }
    const row = await loadMintFileRow(
      input.sql,
      input.ctx.principal.tenantId,
      fileId,
    );
    if (!row) {
      skipped.push({
        fileId,
        reason: 'not found',
        errorCode: 'FILE_NOT_FOUND',
      });
      continue;
    }
    const entryName = nameById.get(fileId) ?? `${fileId}.bin`;
    const resolved = await resolveArchiveEntry(input.sql, row, {
      version: input.body.version,
      strictVersion: input.body.strictVersion === true,
      entryName,
    });
    if ('reason' in resolved) {
      skipped.push(resolved);
      continue;
    }
    items.push(resolved.item);
    manifestEntries.push({
      item: resolved.item,
      mime: resolved.mime,
      sha256: resolved.sha256,
    });
    manifestContentIds.push(row.content_id);
    totalBytes += resolved.item.bytes;
  }
  if (items.length === 0) {
    throw fail('INVALID_CONFIG', {
      message: 'Archive selection has no readable files after authorization.',
    });
  }
  const includeManifest = input.body.includeManifest !== false;
  const archiveId = createId('arc');
  const filename = sanitizeArchiveFilename(input.body.filename);
  const now = selection.snapshotAt;
  let expiresAt: string;
  let streamExp = 0;
  if (mode === 'prepared') {
    expiresAt = new Date(
      Date.now() + input.config.archive.preparedTtlHours * 3_600_000,
    ).toISOString();
  } else {
    const ttl =
      input.body.expiresInSeconds ?? input.config.archive.urlTtlSeconds;
    if (ttl < 30 || ttl > 86_400) {
      throw fail('INVALID_CONFIG', {
        message: 'Archive URL TTL is outside the allowed range.',
      });
    }
    streamExp = deliveryExpiry(ttl);
    expiresAt = new Date(streamExp * 1000).toISOString();
  }
  if (includeManifest) {
    if (input.config.placeholders.enabled) {
      const byContent = await loadPlaceholdersByContentIds(
        input.sql,
        manifestContentIds.filter((id): id is string => Boolean(id)),
      );
      for (let index = 0; index < manifestEntries.length; index += 1) {
        const contentId = manifestContentIds[index];
        const entry = manifestEntries[index];
        if (!entry || !contentId || !byContent.has(contentId)) continue;
        entry.placeholder = byContent.get(contentId) ?? null;
      }
    }
    const manifest = buildArchiveManifest({
      archiveId,
      createdAt: now,
      entries: manifestEntries,
      skipped,
    });
    totalBytes =
      items.reduce((sum, item) => sum + item.bytes, 0) +
      manifestZipSize(manifestJsonBytes(manifest));
  } else {
    totalBytes = items.reduce((sum, item) => sum + item.bytes, 0);
  }
  assertArchiveBytesLimit(input.config, items.length, totalBytes);
  await insertArchive(input.sql, {
    id: archiveId,
    tenantId: input.ctx.principal.tenantId,
    principalId: input.ctx.principal.id,
    status: mode === 'prepared' ? 'preparing' : 'active',
    mode,
    itemsJson: JSON.stringify(items),
    skippedJson: JSON.stringify(skipped),
    totalBytes,
    filename,
    manifestIncluded: includeManifest,
    expiresAt,
    createdAt: now,
    updatedAt: now,
  });
  if (mode === 'prepared') {
    if (!input.dispatchPrepareJob) {
      throw fail('INVALID_CONFIG', {
        message: 'Prepared archive jobs are not configured.',
      });
    }
    const jobId = newArchiveJobId();
    await input.dispatchPrepareJob({ archiveId, jobId });
    const url = (await input.preparedGrantUrl?.(archiveId)) ?? '';
    return {
      archiveId,
      url,
      expiresAt,
      filename,
      fileCount: items.length,
      totalBytes,
      skipped,
      mode: 'prepared',
    };
  }
  const base = input.baseUrl.replace(/\/$/, '');
  const path = archiveContentPath(input.signingSecret, {
    archiveId,
    exp: streamExp,
  });
  return {
    archiveId,
    url: `${base}${path}`,
    expiresAt,
    filename,
    fileCount: items.length,
    totalBytes,
    skipped,
    mode: 'stream',
  };
}
