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
  ArchiveSkipped,
} from '../types/index.js';
import { Readable } from 'node:stream';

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
}): Promise<ArchiveGrant> {
  const mode = input.body.mode ?? 'stream';
  if (mode !== 'stream') {
    throw fail('INVALID_CONFIG', {
      message: 'Only stream archives are supported in this release.',
    });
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
  }> = [];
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
    totalBytes += resolved.item.bytes;
  }
  if (items.length === 0) {
    throw fail('INVALID_CONFIG', {
      message: 'Archive selection has no readable files after authorization.',
    });
  }
  const includeManifest = input.body.includeManifest !== false;
  const archiveId = createId('arc');
  const ttl = input.body.expiresInSeconds ?? input.config.archive.urlTtlSeconds;
  if (ttl < 30 || ttl > 86_400) {
    throw fail('INVALID_CONFIG', {
      message: 'Archive URL TTL is outside the allowed range.',
    });
  }
  const exp = deliveryExpiry(ttl);
  const expiresAt = new Date(exp * 1000).toISOString();
  const filename = sanitizeArchiveFilename(input.body.filename);
  const now = selection.snapshotAt;
  if (includeManifest) {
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
    status: 'active',
    mode: 'stream',
    itemsJson: JSON.stringify(items),
    skippedJson: JSON.stringify(skipped),
    totalBytes,
    filename,
    manifestIncluded: includeManifest,
    expiresAt,
    createdAt: now,
    updatedAt: now,
  });
  const base = input.baseUrl.replace(/\/$/, '');
  const path = archiveContentPath(input.signingSecret, {
    archiveId,
    exp,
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
