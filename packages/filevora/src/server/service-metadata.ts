import type {
  DedupMode,
  DeleteFolderResult,
  FileRecord,
  FolderContents,
  FolderRecord,
  Page,
  Visibility,
} from '../types/index.js';
import type { FileRow } from './service-model.js';
import type { RequestContext } from './request-context.js';
import type { ServiceHandle } from './service-runtime.js';
import { LIVE_FILE_PREDICATE } from './live-file.js';
import { assertFileDisplayName, storedDisplayName } from './folder-name.js';
import {
  createFolder as createFolderOp,
  deleteFolder as deleteFolderOp,
  type ListFoldersInput,
  listFolders as listFoldersOp,
  moveFolder as moveFolderOp,
  renameFolder as renameFolderOp,
  resolveFileParent,
  restoreFolder as restoreFolderOp,
  trashFolder as trashFolderOp,
} from './folders.js';
import { createId, nowIso, sha256 } from '../ids.js';
import { describeIntent } from '../descriptions/policy.js';
import { enqueueAssetDescription } from '../descriptions/queue.js';
import { fail } from '../errors/error.js';
import { hasFocusJsonColumn } from '../metadata/focus-column.js';
import {
  hostMetadataRecord,
  moveParentId,
  normaliseManualTags,
  safeMeta,
} from './service-helpers.js';
import { invalidateDeliveryCache } from '../security/delivery-cache.js';
import { metadataObject, publicAttrs, sanitizeFilename } from '../mime.js';
import {
  publishCommittedWake,
  recordSystemEventRow,
} from '../webhooks/notify.js';
import {
  type ListFolderContentsInput,
  listFolderContents as listFolderContentsOp,
} from './folder-contents.js';

export async function patchAttrs(
  rt: ServiceHandle,
  assetId: string,
  attrs: Record<string, string>,
  ctx: RequestContext,
  mode: 'merge' | 'replace' = 'merge',
): Promise<FileRecord> {
  // Attribute keys and values are never telemetry attributes.
  return rt.traced(
    ctx,
    'file.visibility',
    () => ({ 'filevora.file.id': assetId }),
    () => rt.storeAttrs(assetId, attrs, ctx, mode),
  );
}

export async function storeAttrs(
  rt: ServiceHandle,
  assetId: string,
  attrs: Record<string, string>,
  ctx: RequestContext,
  mode: 'merge' | 'replace',
): Promise<FileRecord> {
  await rt.readFile(assetId, ctx);
  const sql = await rt.db();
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
  return rt.readFile(assetId, ctx);
}

export async function replaceTags(
  rt: ServiceHandle,
  assetId: string,
  tags: Array<{ tag: string; category?: string }>,
  ctx: RequestContext,
): Promise<FileRecord> {
  return rt.tagsOperation(assetId, ctx, () =>
    rt.storeReplacedTags(assetId, tags, ctx),
  );
}

/** `file.visibility` span for the tag, favorite, and library-hidden writes. Never tag values. */
export function tagsOperation(
  rt: ServiceHandle,
  assetId: string,
  ctx: RequestContext,
  fn: () => Promise<FileRecord>,
): Promise<FileRecord> {
  return rt.traced(
    ctx,
    'file.visibility',
    () => ({ 'filevora.file.id': assetId }),
    fn,
  );
}

export async function storeReplacedTags(
  rt: ServiceHandle,
  assetId: string,
  tags: Array<{ tag: string; category?: string }>,
  ctx: RequestContext,
): Promise<FileRecord> {
  await rt.readFile(assetId, ctx);
  const normalized = normaliseManualTags(tags);
  const sql = await rt.db();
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
  return rt.readFile(assetId, ctx);
}

export async function addTags(
  rt: ServiceHandle,
  assetId: string,
  tags: Array<{ tag: string; category?: string }>,
  ctx: RequestContext,
): Promise<FileRecord> {
  return rt.tagsOperation(assetId, ctx, () =>
    rt.storeAddedTags(assetId, tags, ctx),
  );
}

export async function storeAddedTags(
  rt: ServiceHandle,
  assetId: string,
  tags: Array<{ tag: string; category?: string }>,
  ctx: RequestContext,
): Promise<FileRecord> {
  await rt.readFile(assetId, ctx);
  const sql = await rt.db();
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
  return rt.readFile(assetId, ctx);
}

export async function removeTags(
  rt: ServiceHandle,
  assetId: string,
  tags: Array<{ tag: string; category?: string }>,
  ctx: RequestContext,
): Promise<FileRecord> {
  return rt.tagsOperation(assetId, ctx, () =>
    rt.storeRemovedTags(assetId, tags, ctx),
  );
}

export async function storeRemovedTags(
  rt: ServiceHandle,
  assetId: string,
  tags: Array<{ tag: string; category?: string }>,
  ctx: RequestContext,
): Promise<FileRecord> {
  await rt.readFile(assetId, ctx);
  const sql = await rt.db();
  for (const tag of normaliseManualTags(tags)) {
    await sql.run(
      `DELETE FROM filevora_asset_tags WHERE asset_id = ? AND category = ? AND tag = ? AND origin = 'manual'`,
      [assetId, tag.category, tag.tag],
    );
  }
  return rt.readFile(assetId, ctx);
}

export async function setFavorite(
  rt: ServiceHandle,
  assetId: string,
  favorite: boolean,
  ctx: RequestContext,
): Promise<FileRecord> {
  return rt.tagsOperation(assetId, ctx, () =>
    rt.storeFavorite(assetId, favorite, ctx),
  );
}

export async function storeFavorite(
  rt: ServiceHandle,
  assetId: string,
  favorite: boolean,
  ctx: RequestContext,
): Promise<FileRecord> {
  await rt.readFile(assetId, ctx);
  const sql = await rt.db();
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
  return rt.readFile(assetId, ctx);
}

export async function setLibraryHidden(
  rt: ServiceHandle,
  assetId: string,
  hidden: boolean,
  ctx: RequestContext,
): Promise<FileRecord> {
  return rt.tagsOperation(assetId, ctx, () =>
    rt.storeLibraryHidden(assetId, hidden, ctx),
  );
}

export async function storeLibraryHidden(
  rt: ServiceHandle,
  assetId: string,
  hidden: boolean,
  ctx: RequestContext,
): Promise<FileRecord> {
  await rt.readFile(assetId, ctx);
  await (
    await rt.db()
  ).run('UPDATE files SET library_hidden = ?, updated_at = ? WHERE id = ?', [
    hidden ? 1 : 0,
    nowIso(),
    assetId,
  ]);
  return rt.readFile(assetId, ctx);
}

export async function createTextFile(
  rt: ServiceHandle,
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
  return rt.traced(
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
      rt.meteredUpload(ctx, () => rt.storeTextFile(input, ctx), {
        mode: 'text',
        startedAt: Date.now(),
      }),
  );
}

export async function storeTextFile(
  rt: ServiceHandle,
  input: Parameters<ServiceHandle['createTextFile']>[0],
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
  const visibility = rt.resolveVisibility(input.visibility);
  const now = nowIso();
  const fileId = createId('file');
  rt.tel.setAttributes({ 'filevora.file.id': fileId });
  const filename = sanitizeFilename(
    typeof input.name === 'string' && input.name.trim().length > 0
      ? input.name
      : 'note.txt',
  );
  const displayName = storedDisplayName(input.name, filename, fileId);
  const encoded = new TextEncoder().encode(input.text);
  const textBytes = encoded.byteLength;
  const checksum = sha256(encoded);
  const reservedOwner = rt.quotaOwnerId(ctx);
  const sql = await rt.db();
  const skipQuota = await rt.shouldSkipQuotaForReturnExisting(ctx, sql, {
    fileId,
    ownerId: reservedOwner,
    checksum,
    bytes: textBytes,
    detectedMime: 'text/plain',
    onDuplicate: input.onDuplicate,
  });
  await sql.transaction(async () => {
    const parentId = await rt.parentForNewFile(sql, ctx, input.parentId);
    if (!skipQuota) {
      await rt.assertQuota(ctx, textBytes, {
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
      rt.freshSalt(),
      fileId,
    ]);
  });
  const deduped = await rt.runDedupIfConfigured(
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
  await rt.bumpUsageCache(ctx.principal.tenantId);
  if (deduped) return deduped;
  return rt.readFile(fileId, ctx);
}

export async function setVisibility(
  rt: ServiceHandle,
  assetId: string,
  visibility: Visibility,
  ctx: RequestContext,
): Promise<FileRecord> {
  // The visibility value is not a telemetry attribute.
  return rt.traced(
    ctx,
    'file.visibility',
    () => ({ 'filevora.file.id': assetId }),
    () => rt.storeVisibility(assetId, visibility, ctx),
  );
}

export async function storeVisibility(
  rt: ServiceHandle,
  assetId: string,
  visibility: Visibility,
  ctx: RequestContext,
): Promise<FileRecord> {
  if (visibility !== 'public' && visibility !== 'private') {
    throw fail('INVALID_CONFIG', {
      message: 'visibility must be public or private.',
    });
  }
  await rt.readFile(assetId, ctx);
  const next = rt.resolveVisibility(visibility);
  await (
    await rt.db()
  ).run('UPDATE files SET visibility = ?, updated_at = ? WHERE id = ?', [
    next,
    nowIso(),
    assetId,
  ]);
  await invalidateDeliveryCache(ctx.principal.tenantId, assetId);
  return rt.readFile(assetId, ctx);
}

/** Queue or refresh a Gemini description. Stored mode and a key are required. */
export async function describeFile(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
): Promise<FileRecord> {
  return rt.traced(
    ctx,
    'process.request',
    () => ({ 'filevora.file.id': fileId }),
    async () => {
      await rt.readFile(fileId, ctx);
      if (ctx.policy?.describe === false) return rt.readFile(fileId, ctx);
      describeIntent(true, rt.config);
      await rt.markDescribe(fileId);
      await rt.finishDescribe(fileId, {
        retrigger: true,
        requestedBy: ctx.principal.id,
      });
      return rt.readFile(fileId, ctx);
    },
  );
}

export async function hasReadyOptimized(
  rt: ServiceHandle,
  fileId: string,
): Promise<boolean> {
  const row = await (
    await rt.db()
  ).get<{ found: number }>(
    `SELECT 1 AS found FROM variants WHERE file_id = ? AND name = 'optimized' AND status = 'ready'`,
    [fileId],
  );
  return Boolean(row);
}

export async function markDescribe(
  rt: ServiceHandle,
  fileId: string,
): Promise<void> {
  await (
    await rt.db()
  ).run(
    `UPDATE files SET describe_requested = 1, description_status = 'pending', description_error = NULL, updated_at = ? WHERE id = ?`,
    [nowIso(), fileId],
  );
}

export async function finishDescribe(
  rt: ServiceHandle,
  fileId: string,
  opts: { retrigger?: boolean; requestedBy?: string } = {},
): Promise<void> {
  try {
    const row = await (
      await rt.db()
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
          (await rt.hasReadyOptimized(fileId)))
      )
    ) {
      return;
    }
    await enqueueAssetDescription(
      await rt.db(),
      await rt.driver(),
      rt.config,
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
 * Rename the public display name. Works while folders are off.
 * Updates `display_name` and `updated_at` only.
 */
/**
 * Store a manual focus point, or clear it, then re-encode smart rows only.
 * Counterparts stay. A disabled feature, a non-image, or a bad point writes nothing.
 */
export async function setFocus(
  rt: ServiceHandle,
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
  if (!rt.config.smartCrop.enabled) throw fail('SMART_CROP_DISABLED');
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
  const record = await rt.readFile(fileId, ctx);
  const mime = record.detectedMime ?? '';
  if (!mime.startsWith('image/')) throw fail('SMART_CROP_UNSUPPORTED');
  const state = record.processingState;
  if (state !== 'failed' && state !== 'partially_ready' && state !== 'ready') {
    throw fail('JOB_NOT_RETRYABLE', {
      message: `Cannot set focus on a file in state ${state}.`,
    });
  }
  const sql = await rt.db();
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
  await rt.requeueFile(fileId, { smartCropOnly: true, onlyFailed: false }, ctx);
  return rt.readFile(fileId, ctx);
}

export async function renameFile(
  rt: ServiceHandle,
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
  const sql = await rt.db();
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
    await recordSystemEventRow(sql, rt.config, {
      tenantId: ctx.principal.tenantId,
      fileId: row.id,
      type: 'file.renamed',
      payload: { fileId: row.id },
      actor: ctx.principal.id,
      webhook: false,
      deferWake: true,
    });
  });
  await publishCommittedWake(rt.config, ctx.principal.tenantId);
  return rt.readFile(fileId, ctx);
}

/**
 * Move one file. Updates `parent_id` and `updated_at` only.
 * Feature off throws `FOLDERS_DISABLED` and writes nothing.
 */
export async function moveFile(
  rt: ServiceHandle,
  fileId: string,
  input: { parentId: string | null },
  ctx: RequestContext,
): Promise<FileRecord> {
  return rt.moveFileParent(fileId, input, ctx);
}

export async function moveFileParent(
  rt: ServiceHandle,
  fileId: string,
  input: { parentId: string | null },
  ctx: RequestContext,
): Promise<FileRecord> {
  if (!rt.config.defaults.folders) throw fail('FOLDERS_DISABLED');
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
  const sql = await rt.db();
  await sql.transaction(async () => {
    const row = await sql.get<{ id: string }>(
      `SELECT id FROM files
         WHERE id = ? AND tenant_id = ? AND ${LIVE_FILE_PREDICATE}`,
      [fileId, ctx.principal.tenantId],
    );
    if (!row) throw fail('FILE_NOT_FOUND');
    const parentId = await resolveFileParent(
      rt.config,
      sql,
      ctx.principal.tenantId,
      requested,
    );
    const now = nowIso();
    await sql.run(
      `UPDATE files SET parent_id = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`,
      [parentId, now, row.id, ctx.principal.tenantId],
    );
    await recordSystemEventRow(sql, rt.config, {
      tenantId: ctx.principal.tenantId,
      fileId: row.id,
      type: 'file.moved',
      payload: { fileId: row.id },
      actor: ctx.principal.id,
      webhook: false,
      deferWake: true,
    });
  });
  await publishCommittedWake(rt.config, ctx.principal.tenantId);
  return rt.readFile(fileId, ctx);
}

export async function createFolder(
  rt: ServiceHandle,
  input: { name: string; parentId?: string | null },
  ctx: RequestContext,
): Promise<FolderRecord> {
  return createFolderOp(rt.config, () => rt.db(), input, ctx);
}

export async function listFolders(
  rt: ServiceHandle,
  input: ListFoldersInput,
  ctx: RequestContext,
): Promise<Page<FolderRecord>> {
  return listFoldersOp(rt.config, () => rt.db(), input, ctx);
}

/**
 * One page of child folders, then files. Ready derived version URLs are
 * signed in process. Does not write `last_accessed_at` or `updated_at`.
 */
export async function listFolderContents(
  rt: ServiceHandle,
  input: ListFolderContentsInput,
  ctx: RequestContext,
): Promise<FolderContents> {
  return listFolderContentsOp(
    rt.config,
    () => rt.db(),
    () => rt.signingKeys()[0] ?? '',
    input,
    ctx,
  );
}

export async function renameFolder(
  rt: ServiceHandle,
  id: string,
  input: { name: string },
  ctx: RequestContext,
): Promise<FolderRecord> {
  return renameFolderOp(rt.config, () => rt.db(), id, input, ctx);
}

export async function moveFolder(
  rt: ServiceHandle,
  id: string,
  input: { parentId: string | null },
  ctx: RequestContext,
): Promise<FolderRecord> {
  return moveFolderOp(rt.config, () => rt.db(), id, input, ctx);
}

/**
 * Permanently delete a folder and reattach its children to its parent.
 * Ignores trash. Does not delete file rows or object bytes.
 */
export async function deleteFolder(
  rt: ServiceHandle,
  id: string,
  ctx: RequestContext,
): Promise<DeleteFolderResult> {
  return deleteFolderOp(rt.config, () => rt.db(), id, ctx);
}

/** Set `trashed_at` on this folder only. Children stay where they are. */
export async function trashFolder(
  rt: ServiceHandle,
  id: string,
  ctx: RequestContext,
): Promise<FolderRecord> {
  return trashFolderOp(rt.config, () => rt.db(), id, ctx);
}

/** Clear `trashed_at` on this folder only. Children stay where they are. */
export async function restoreFolder(
  rt: ServiceHandle,
  id: string,
  ctx: RequestContext,
): Promise<FolderRecord> {
  return restoreFolderOp(rt.config, () => rt.db(), id, ctx);
}
