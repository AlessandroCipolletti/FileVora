import type { DedupMode, FileRecord } from '../types/index.js';
import type {
  DirectUploadGrant,
  SessionRow,
  UploadProbe,
} from './service-model.js';
import type { RequestContext } from './request-context.js';
import type { ServiceHandle } from './service-runtime.js';
import {
  addSeconds,
  assetObjectKey,
  createId,
  extensionForMime,
  nowIso,
  sha256,
} from '../ids.js';
import { assertDetectedSize } from '../safety/limits.js';
import {
  assertUploadFields,
  compatibleMime,
  hostMetadataJson,
  recordUpload,
  telemetryKind,
} from './service-helpers.js';
import { fail } from '../errors/error.js';
import { fileKindOf } from '../telemetry/attributes.js';
import { mimeAllowed, sanitizeFilename, sniffMime } from '../mime.js';
import { putReplacingSharedKey } from './content-ref.js';
import { readAll } from '../storage/stage.js';
import { storedDisplayName } from './folder-name.js';
import { stripImageMetadata } from '../safety/exif.js';

/**
 * Authorize a browser or client to upload straight to S3.
 * `single` is one presigned PUT. `multipart` is a resumable part list.
 * The host still proxies chunked uploads through writePart. Direct upload is the S3 grant.
 */
export async function createDirectUpload(
  rt: ServiceHandle,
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
  return rt.traced(
    ctx,
    'upload.create',
    () => ({
      'filevora.upload.mode': 'direct',
      'filevora.file.kind': telemetryKind(input?.mimeType),
      'filevora.preset': rt.knownPreset(input?.preset),
      'filevora.bytes': input?.bytes,
    }),
    () => rt.grantDirectUpload(input, ctx),
  );
}

export async function grantDirectUpload(
  rt: ServiceHandle,
  input: Parameters<ServiceHandle['createDirectUpload']>[0],
  ctx: RequestContext,
): Promise<DirectUploadGrant> {
  assertUploadFields(input);
  if (!Number.isInteger(input.bytes) || input.bytes < 1) {
    throw fail('FILE_TOO_LARGE', {
      message: 'bytes must be a positive integer.',
    });
  }
  const maxFileBytes = rt.maxFileBytesFor(ctx);
  if (input.bytes > maxFileBytes) {
    throw fail('FILE_TOO_LARGE', {
      message: `The file is larger than the ${maxFileBytes} byte limit.`,
    });
  }
  const filename = sanitizeFilename(input.filename);
  const mimeType = input.mimeType;
  if (!mimeAllowed(mimeType, rt.config.defaults.allowedMimeTypes)) {
    throw fail('UNSUPPORTED_MIME', { context: { detectedType: mimeType } });
  }
  const wanted = rt.wantsDescribe(ctx, input.describe);
  const mode =
    input.mode ??
    (input.bytes >= rt.config.storage.s3.multipartThresholdBytes
      ? 'multipart'
      : 'single');
  const now = nowIso();
  const fileId = createId('file');
  rt.tel.setAttributes({ 'filevora.file.id': fileId });
  const displayName = storedDisplayName(input.filename, filename, fileId);
  const sessionId = createId('upl');
  const partSize = rt.config.upload.chunkBytes;
  const partCount = mode === 'single' ? 1 : Math.ceil(input.bytes / partSize);
  if (partCount > 10_000) throw fail('FILE_TOO_LARGE');
  const expiresAt = addSeconds(now, rt.config.upload.ttlSeconds);
  const key = assetObjectKey(
    ctx.principal.tenantId,
    fileId,
    'original',
    extensionForMime(mimeType),
  );
  const preset = rt.presetName(ctx, input.preset);
  const hostMeta = hostMetadataJson({
    ...(input.attrs ?? input.metadata ?? {}),
    ...(input.onDuplicate ? { filevoraOnDuplicate: input.onDuplicate } : {}),
  });
  const sql = await rt.db();
  const reservedOwner = rt.quotaOwnerId(ctx);
  await sql.transaction(async () => {
    const parentId = await rt.parentForNewFile(sql, ctx, input.parentId);
    await rt.assertQuota(ctx, input.bytes, {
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
      rt.freshSalt(),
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
  await rt.bumpUsageCache(ctx.principal.tenantId);
  if (wanted) await rt.markDescribe(fileId);
  const storage = await rt.s3();
  const grant = rt.config.storage.s3.uploadGrantTtlSeconds;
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
export async function completeDirectUpload(
  rt: ServiceHandle,
  sessionId: string,
  input: {
    parts?: Array<{ partNumber: number; etag: string }>;
    describe?: boolean;
    onDuplicate?: DedupMode;
  },
  ctx: RequestContext,
): Promise<FileRecord> {
  return rt.traced(
    ctx,
    'upload.complete',
    { 'filevora.upload.mode': 'direct' },
    () =>
      rt.meteredUpload(ctx, (probe) =>
        rt.verifyDirectUpload(sessionId, input, ctx, probe),
      ),
  );
}

/**
 * Run one upload completion and record the upload metrics (D17). The probe
 * exists only while a meter is registered; with none this is a direct call.
 */
export async function meteredUpload(
  rt: ServiceHandle,
  ctx: RequestContext,
  run: (probe: UploadProbe | undefined) => Promise<FileRecord>,
  known?: UploadProbe,
): Promise<FileRecord> {
  if (!rt.tel.metering) return run(undefined);
  const probe: UploadProbe = { ...known };
  const tenantId = ctx.principal?.tenantId;
  try {
    const record = await run(probe);
    recordUpload(rt.tel, probe, tenantId, {
      bytes: record.bytes,
      mime: record.detectedMime,
    });
    return record;
  } catch (error) {
    recordUpload(rt.tel, probe, tenantId, { error });
    throw error;
  }
}

export async function verifyDirectUpload(
  rt: ServiceHandle,
  sessionId: string,
  input: {
    parts?: Array<{ partNumber: number; etag: string }>;
    describe?: boolean;
    onDuplicate?: DedupMode;
  },
  ctx: RequestContext,
  probe?: UploadProbe,
): Promise<FileRecord> {
  const session = await rt.requireSession(sessionId, ctx.principal);
  rt.tel.setAttributes({ 'filevora.file.id': session.file_id });
  const onDuplicate =
    input.onDuplicate ?? rt.dedupOnDuplicateFromMeta(session.metadata_json);
  if (probe) {
    probe.mode = 'direct';
    probe.startedAt = Date.parse(session.created_at);
    // A second complete of a verified session is the same upload: the
    // first one was already counted (same rule as `assembleUpload`).
    probe.skip = session.status === 'verified';
  }
  if (rt.wantsDescribe(ctx, input.describe)) {
    await rt.markDescribe(session.file_id);
  } else if (input.describe === false || ctx.policy?.describe === false) {
    await (
      await rt.db()
    ).run(
      `UPDATE files SET describe_requested = 0, description_status = NULL, updated_at = ? WHERE id = ?`,
      [nowIso(), session.file_id],
    );
  }
  await rt.assertSessionOpen(session);
  if (session.transport === 's3-multipart') {
    return rt.completeS3(session, input, ctx);
  }
  if (session.transport !== 's3-put' || !session.object_key) {
    throw fail('INVALID_CONFIG', {
      message: 'This session is not a direct S3 upload.',
    });
  }
  const storage = await rt.s3();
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
  const stripped = stripImageMetadata(bytes, rt.config.safety.exif);
  if (stripped.byteLength !== bytes.byteLength || stripped !== bytes) {
    const changed = Buffer.from(stripped);
    if (!changed.equals(bytes)) {
      const sql = await rt.db();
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
  const detected = await rt.tel.span('filevora.upload.sniff', {}, (span) => {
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
    if (!mimeAllowed(sniffed, rt.config.defaults.allowedMimeTypes)) {
      throw fail('UNSUPPORTED_MIME', {
        context: { detectedType: sniffed },
      });
    }
    return sniffed;
  });
  rt.tel.setAttributes({
    'filevora.file.kind': fileKindOf(detected),
    'filevora.bytes': bytes.byteLength,
  });
  const now = nowIso();
  const checksum = sha256(bytes);
  const sql = await rt.db();
  const skipQuota = await rt.shouldSkipQuotaForReturnExisting(ctx, sql, {
    fileId: session.file_id,
    ownerId: session.owner_id,
    checksum,
    bytes: bytes.byteLength,
    detectedMime: detected,
    onDuplicate,
  });
  await sql.transaction(async () => {
    if (!skipQuota) {
      await rt.assertQuota(ctx, bytes.byteLength, {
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
    await rt.acceptOriginal(
      session.file_id,
      objectKey,
      detected,
      bytes.byteLength,
      bytes,
    )
  ) {
    const deduped = await rt.runDedupIfConfigured(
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
      await rt.bumpUsageCache(ctx.principal.tenantId);
      return deduped;
    }
    const queued = await rt.enqueuePreset(session.file_id, detected, ctx);
    if (!queued) {
      await rt.queueWebhook(session.file_id, ctx, 'upload.completed');
    }
  }
  await rt.finishDescribe(session.file_id);
  await rt.bumpUsageCache(ctx.principal.tenantId);
  return rt.readFile(session.file_id, ctx);
}

export async function completeS3(
  rt: ServiceHandle,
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
  const storage = await rt.s3();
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
  const { stored, bytes, checksum } = await rt.tel.span(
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
  const detected = await rt.tel.span('filevora.upload.sniff', {}, (span) => {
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
  });
  rt.tel.setAttributes({
    'filevora.file.kind': fileKindOf(detected),
    'filevora.bytes': stored.bytes,
  });
  if (input.checksum && input.checksum.toLowerCase() !== checksum)
    throw fail('CHECKSUM_MISMATCH');
  const onDuplicate = rt.dedupOnDuplicateFromMeta(session.metadata_json);
  const now = nowIso();
  const sql = await rt.db();
  const skipQuota = await rt.shouldSkipQuotaForReturnExisting(ctx, sql, {
    fileId: session.file_id,
    ownerId: session.owner_id,
    checksum,
    bytes: stored.bytes,
    detectedMime: detected,
    onDuplicate,
  });
  await sql.transaction(async () => {
    if (!skipQuota) {
      await rt.assertQuota(ctx, stored.bytes, {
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
    await rt.audit(sql, ctx.principal, session.file_id, 'upload.complete', {
      checksum,
      transport: 's3-multipart',
    });
  });
  assertDetectedSize(
    detected,
    stored.bytes,
    rt.config.safety.typeMaxBytes,
    rt.config.defaults.maxFileBytes,
  );
  if (
    await rt.acceptOriginal(
      session.file_id,
      session.object_key ?? '',
      detected,
      stored.bytes,
      bytes,
    )
  ) {
    const deduped = await rt.runDedupIfConfigured(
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
      return rt.finishDedupedUpload(deduped, session.file_id, ctx, {
        detectedMime: detected,
        bytes: stored.bytes,
        originalKey: session.object_key ?? '',
      });
    }
    await rt.runVerifiedUploadPlaceholder(session.file_id, {
      detectedMime: detected,
      bytes: stored.bytes,
      originalKey: session.object_key ?? '',
    });
    const queued = await rt.enqueuePreset(session.file_id, detected, ctx);
    if (!queued)
      await rt.queueWebhook(session.file_id, ctx, 'upload.completed');
  }
  await rt.finishDescribe(session.file_id);
  await rt.bumpUsageCache(ctx.principal.tenantId);
  return rt.readFileAfterVerifiedUpload(session.file_id, ctx, {
    detectedMime: detected,
    bytes: stored.bytes,
    originalKey: session.object_key ?? '',
  });
}
