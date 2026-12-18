import type { DedupMode, FileRecord, Visibility } from '../types/index.js';
import type { RequestContext } from './request-context.js';
import type { ServiceHandle } from './service-runtime.js';
import type { WebhookRequest } from '../webhooks/target.js';
import { assertDetectedSize } from '../safety/limits.js';
import { assetObjectKey, createId, extensionForMime, nowIso } from '../ids.js';
import { checkRemoteUrl } from '../remote/policy.js';
import { downloadRemote } from '../remote/download.js';
import { fail, isFileSdkError } from '../errors/error.js';
import {
  hostMetadataRecord,
  quotaFailureMetadata,
  recordUpload,
  remoteFilename,
  remotePathSegment,
  safeMeta,
} from './service-helpers.js';
import { hostnameOnly } from '../telemetry/attributes.js';
import { mimeAllowed, sanitizeFilename } from '../mime.js';
import { presetQueueAction } from '../presets/expand.js';
import { recordProcessingProgress } from '../queue/processing-queue.js';
import { storedDisplayName } from './folder-name.js';

/**
 * Create an asset from a remote URL and return its id immediately.
 * The download and the normal encoding queue continue after this returns.
 */
export async function createFromUrl(
  rt: ServiceHandle,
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
  return rt.traced(ctx, 'file.import', { 'filevora.upload.mode': 'url' }, () =>
    rt.startRemoteImport(input, ctx),
  );
}

export async function startRemoteImport(
  rt: ServiceHandle,
  input: Parameters<ServiceHandle['createFromUrl']>[0],
  ctx: RequestContext,
): Promise<FileRecord> {
  if (typeof input.url !== 'string' || !input.url) {
    throw fail('INVALID_CONFIG', { message: 'url is required.' });
  }
  const preset = rt.presetName(ctx, input.preset);
  const wanted = rt.wantsDescribe(ctx, input.describe);
  const visibility = rt.resolveVisibility(input.visibility);
  const fileId = createId('file');
  rt.tel.setAttributes({ 'filevora.file.id': fileId });
  const segment = remotePathSegment(input.url);
  const filename = sanitizeFilename(remoteFilename(input.url));
  const displayName = storedDisplayName(segment, filename, fileId);
  const sql = await rt.db();
  const parentId = await rt.parentForNewFile(sql, ctx, input.parentId);
  await checkRemoteUrl(input.url, rt.config.remote, 'request');
  await rt.s3();
  const now = nowIso();
  const reservedOwner = rt.quotaOwnerId(ctx);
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
        ...(await rt.checkedWebhook(input.webhook)),
      }),
      now,
      now,
    ],
  );
  await sql.run('UPDATE files SET url_salt = ? WHERE id = ?', [
    rt.freshSalt(),
    fileId,
  ]);
  if (wanted) await rt.markDescribe(fileId);
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), rt.config.remote.timeoutMs);
  rt.remoteStops.add(stop);
  rt.remoteProgress.set(fileId, { received: 0, total: null });
  const downloadStarted = Date.now();
  const task: Promise<void> = rt
    .finishRemote(fileId, input.url, ctx, stop.signal, downloadStarted)
    .finally(() => {
      clearTimeout(timer);
      rt.remoteStops.delete(stop);
      rt.remoteProgress.delete(fileId);
      rt.remoteTasks.delete(task);
    });
  rt.remoteTasks.add(task);
  await rt.bumpUsageCache(ctx.principal.tenantId);
  return rt.readFile(fileId, ctx);
}

export async function finishRemote(
  rt: ServiceHandle,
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
    const { remote, stored, objectKey } = await rt.tel.span(
      'filevora.upload.download',
      () => ({ 'server.address': hostnameOnly(url) }),
      async (span) => {
        try {
          const remote = await downloadRemote({
            url,
            policy: rt.config.remote,
            signal,
            onProgress: (received, total) => {
              rt.remoteProgress.set(fileId, { received, total });
              const ratio = total && total > 0 ? received / total : 0;
              void recordProcessingProgress(fileId, ratio, startedAtMs, {
                received,
                total,
              }).catch(() => undefined);
            },
          });
          if (!mimeAllowed(remote.mime, rt.config.defaults.allowedMimeTypes)) {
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
          const storage = rt.storage ?? (await rt.s3());
          if (!storage) throw fail('STORAGE_UNAVAILABLE');
          const stored = await storage.putObject({
            key: objectKey,
            body: remote.bytes,
            contentType: remote.mime,
          });
          span.set({ 'filevora.bytes': stored.bytes });
          const maxFileBytes = rt.maxFileBytesFor(ctx);
          if (stored.bytes > maxFileBytes) {
            throw fail('FILE_TOO_LARGE', {
              message: `The file is larger than the ${maxFileBytes} byte limit.`,
            });
          }
          assertDetectedSize(
            remote.mime,
            stored.bytes,
            rt.config.safety.typeMaxBytes,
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
    const sql = await rt.db();
    const metaRow = await sql.get<{
      owner_id: string;
      metadata_json: string;
    }>('SELECT owner_id, metadata_json FROM files WHERE id = ?', [fileId]);
    const onDuplicate = rt.dedupOnDuplicateFromMeta(
      metaRow?.metadata_json ?? '{}',
    );
    const skipQuota = await rt.shouldSkipQuotaForReturnExisting(ctx, sql, {
      fileId,
      ownerId: metaRow?.owner_id ?? rt.quotaOwnerId(ctx),
      checksum: stored.checksum ?? '',
      bytes: stored.bytes,
      detectedMime: remote.mime,
      onDuplicate,
    });
    await sql.transaction(async () => {
      if (!skipQuota) {
        await rt.assertQuota(ctx, stored.bytes, {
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
    if (await rt.acceptOriginal(fileId, objectKey, remote.mime, stored.bytes)) {
      const presetRow = await (
        await rt.db()
      ).get<{ preset: string | null }>(
        'SELECT preset FROM files WHERE id = ?',
        [fileId],
      );
      const deduped = await rt.runDedupIfConfigured(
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
        await rt.bumpUsageCache(ctx.principal.tenantId);
        recordUpload(
          rt.tel,
          { mode: 'url', startedAt: startedAtMs },
          ctx.principal.tenantId,
          { bytes: stored.bytes, mime: remote.mime },
        );
        return;
      }
      const willQueueAsync =
        rt.config.processing.mode !== 'sync' &&
        presetQueueAction(
          presetRow?.preset || rt.config.defaults.preset,
          remote.mime,
          rt.config.presets,
        ) !== 'skip';
      await (
        await rt.db()
      ).run(
        willQueueAsync
          ? `UPDATE files SET upload_state = 'verified', processing_state = 'queued', updated_at = ? WHERE id = ?`
          : `UPDATE files SET upload_state = 'verified', updated_at = ? WHERE id = ?`,
        [nowIso(), fileId],
      );
      const queued = await rt.enqueuePreset(fileId, remote.mime, ctx);
      if (!queued) await rt.queueWebhook(fileId, ctx, 'upload.completed');
    }
    await rt.finishDescribe(fileId);
    await rt.bumpUsageCache(ctx.principal.tenantId);
    // Upload metrics (D17): download start to stored and verified.
    recordUpload(
      rt.tel,
      { mode: 'url', startedAt: startedAtMs },
      ctx.principal.tenantId,
      { bytes: stored.bytes, mime: remote.mime },
    );
  } catch (error) {
    recordUpload(
      rt.tel,
      { mode: 'url', startedAt: startedAtMs },
      ctx.principal.tenantId,
      { error },
    );
    if (key) await rt.deleteIfUnshared(key);
    const code = isFileSdkError(error) ? error.code : 'REMOTE_URL_BLOCKED';
    const now = nowIso();
    const current = await (
      await rt.db()
    ).get<{ metadata_json: string }>(
      'SELECT metadata_json FROM files WHERE id = ?',
      [fileId],
    );
    const meta = safeMeta(current?.metadata_json);
    // Drop reserved bytes. The object is gone; the row stays so progress
    // and get() can still report filevoraImportError.
    await (
      await rt.db()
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
    await rt
      .queueWebhook(fileId, ctx, 'processing.failed')
      .catch(() => undefined);
    await rt.bumpUsageCache(ctx.principal.tenantId);
  }
}
