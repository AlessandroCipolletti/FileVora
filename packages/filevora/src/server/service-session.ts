import type {
  CreateUploadInput,
  PartRow,
  SessionRow,
  UploadProbe,
} from './service-model.js';
import type { FileRecord, Principal, Upload } from '../types/index.js';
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
  isMostlyText,
  mapPart,
  sessionUploadMode,
  telemetryKind,
} from './service-helpers.js';
import { concatStored } from '../storage/stage.js';
import { contentOwnsKey } from './content-ref.js';
import { fail, isFileSdkError } from '../errors/error.js';
import { fileKindOf } from '../telemetry/attributes.js';
import {
  metadataObject,
  mimeAllowed,
  sanitizeFilename,
  sniffMime,
} from '../mime.js';
import { storedDisplayName } from './folder-name.js';

export async function createUpload(
  rt: ServiceHandle,
  input: CreateUploadInput,
  ctx: RequestContext,
): Promise<Upload> {
  return rt.traced(
    ctx,
    'upload.create',
    () => ({
      'filevora.upload.mode': 'chunked',
      'filevora.file.kind': telemetryKind(input?.mimeType),
      'filevora.preset': rt.knownPreset(input?.preset),
      'filevora.bytes': input?.bytes,
    }),
    () => rt.openUploadSession(input, ctx),
  );
}

export async function openUploadSession(
  rt: ServiceHandle,
  input: CreateUploadInput,
  ctx: RequestContext,
): Promise<Upload> {
  assertUploadFields(input);
  const policy = ctx.policy ?? {};
  const maxFileBytes = rt.maxFileBytesFor(ctx);
  const mimeType = input.mimeType.toLowerCase();
  if (
    !Number.isInteger(input.bytes) ||
    input.bytes < 1 ||
    input.bytes > maxFileBytes
  ) {
    throw fail('FILE_TOO_LARGE');
  }
  if (
    (policy.allowedMimeTypes &&
      !mimeAllowed(mimeType, policy.allowedMimeTypes)) ||
    !mimeAllowed(mimeType, rt.config.defaults.allowedMimeTypes)
  )
    throw fail('UNSUPPORTED_MIME');
  const sql = await rt.db();
  const filename = sanitizeFilename(input.filename);
  const ownerId = ctx.ownerId || policy.ownerId;
  if (input.checksum && !/^[a-f0-9]{64}$/i.test(input.checksum)) {
    throw fail('CHECKSUM_MISMATCH', {
      message: 'checksum must be a SHA-256 hex digest.',
    });
  }
  let metadata: Record<string, string>;
  try {
    metadata = {
      ...metadataObject(input.metadata),
      ...(await rt.checkedWebhook(input.webhook)),
      ...(input.onDuplicate ? { filevoraOnDuplicate: input.onDuplicate } : {}),
    };
  } catch (error) {
    if (isFileSdkError(error)) throw error;
    throw fail('INVALID_CONFIG', {
      message: error instanceof Error ? error.message : 'Invalid metadata.',
    });
  }
  const preset = rt.presetName(ctx, input.preset);
  const wanted = rt.wantsDescribe(ctx, input.describe);
  const visibility = rt.resolveVisibility(input.visibility);
  const reservedOwner = ownerId || ctx.principal.id;
  if (input.checksum) {
    const instant = await rt.tryInstantDedupOnCreate({
      input,
      ctx,
      sql,
      filename,
      mimeType,
      preset,
      visibility,
      metadata,
      reservedOwner,
      wanted,
    });
    if (instant) return instant;
  }
  if (input.idempotencyKey) {
    const existing = await sql.get<SessionRow>(
      'SELECT * FROM upload_sessions WHERE tenant_id = ? AND idempotency_key = ?',
      [ctx.principal.tenantId, input.idempotencyKey],
    );
    if (existing) {
      if (
        existing.declared_bytes !== input.bytes ||
        existing.declared_mime !== mimeType ||
        existing.filename !== filename
      ) {
        throw fail('IDEMPOTENCY_CONFLICT');
      }
      // Replay returns the original row. A different parentId or display name is not written.
      rt.tel.setAttributes({ 'filevora.file.id': existing.file_id });
      if (wanted) await rt.markDescribe(existing.file_id);
      return await rt.mapSession(existing);
    }
  }
  const now = nowIso();
  const fileId = createId('file');
  rt.tel.setAttributes({ 'filevora.file.id': fileId });
  const displayName = storedDisplayName(input.filename, filename, fileId);
  const sessionId = createId('upl');
  const partSize = rt.config.upload.chunkBytes;
  const partCount = Math.ceil(input.bytes / partSize);
  if (partCount > 10_000) throw fail('FILE_TOO_LARGE');
  const expiresAt = addSeconds(now, rt.config.upload.ttlSeconds);
  await sql.transaction(async () => {
    const parentId = await rt.parentForNewFile(sql, ctx, input.parentId);
    await rt.assertQuota(ctx, input.bytes, {
      sql,
      ownerId: reservedOwner,
      mode: 'chunked',
    });
    await sql.run(
      `INSERT INTO files (
          id, tenant_id, owner_id, original_name, display_name, parent_id, declared_mime, detected_mime, bytes, checksum,
          original_object_key, visibility, upload_state, processing_state, preset, metadata_json,
          pinned, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?, 'authorized', 'none', ?, ?, 0, ?, ?, NULL)`,
      [
        fileId,
        ctx.principal.tenantId,
        reservedOwner,
        filename,
        displayName,
        parentId,
        mimeType,
        input.bytes,
        visibility,
        preset,
        JSON.stringify(metadata),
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
        'chunked-http',
        partSize,
        input.bytes,
        partCount,
        expiresAt,
        input.idempotencyKey ?? null,
        mimeType,
        filename,
        preset,
        JSON.stringify(metadata),
        input.checksum?.toLowerCase() ?? null,
        now,
      ],
    );
    await rt.audit(sql, ctx.principal, fileId, 'session.create', {
      sessionId,
    });
  });
  const created = await sql.get<SessionRow>(
    'SELECT * FROM upload_sessions WHERE id = ?',
    [sessionId],
  );
  if (!created)
    throw fail('STORAGE_UNAVAILABLE', {
      message: 'The upload session was not stored.',
    });
  if (wanted) await rt.markDescribe(fileId);
  await rt.bumpUsageCache(ctx.principal.tenantId);
  return await rt.mapSession(created);
}

export async function partUploadUrls(
  rt: ServiceHandle,
  sessionId: string,
  ctx: RequestContext,
): Promise<Record<string, string>> {
  return rt.traced(ctx, 'upload.create', {}, () =>
    rt.signSessionParts(sessionId, ctx),
  );
}

export async function signSessionParts(
  rt: ServiceHandle,
  sessionId: string,
  ctx: RequestContext,
): Promise<Record<string, string>> {
  const session = await rt.requireSession(sessionId, ctx.principal);
  if (
    session.transport !== 's3-multipart' ||
    !session.storage_upload_id ||
    !session.object_key
  )
    return {};
  const storage = await rt.s3();
  if (!storage.signUploadPart) return {};
  const urls: Record<string, string> = {};
  for (let partNumber = 1; partNumber <= session.part_count; partNumber += 1) {
    const signed = await storage.signUploadPart({
      key: session.object_key,
      uploadId: session.storage_upload_id,
      partNumber,
      expiresInSeconds: rt.config.storage.s3.uploadGrantTtlSeconds,
    });
    urls[String(partNumber)] = signed.url;
  }
  return urls;
}

export async function getUpload(
  rt: ServiceHandle,
  id: string,
  ctx: RequestContext,
): Promise<Upload> {
  return rt.traced(ctx, 'upload.read', {}, async () =>
    rt.mapSession(await rt.requireSession(id, ctx.principal)),
  );
}

export async function writePart(
  rt: ServiceHandle,
  sessionId: string,
  partNumber: number,
  body: Uint8Array,
  ctx: RequestContext,
): Promise<{ partNumber: number; etag: string; bytes: number }> {
  return rt.traced(
    ctx,
    'upload.write',
    () => ({
      'filevora.upload.mode': 'chunked',
      'filevora.bytes': body?.byteLength,
    }),
    () => rt.storePart(sessionId, partNumber, body, ctx),
  );
}

export async function storePart(
  rt: ServiceHandle,
  sessionId: string,
  partNumber: number,
  body: Uint8Array,
  ctx: RequestContext,
): Promise<{ partNumber: number; etag: string; bytes: number }> {
  const sql = await rt.db();
  const session = await rt.requireSession(sessionId, ctx.principal);
  rt.tel.setAttributes({ 'filevora.file.id': session.file_id });
  await rt.assertSessionOpen(session);
  if (
    !Number.isInteger(partNumber) ||
    partNumber < 1 ||
    partNumber > session.part_count
  ) {
    throw fail('UPLOAD_PART_MISSING', {
      message: 'The part number is outside the session.',
    });
  }
  const expected =
    partNumber === session.part_count
      ? session.declared_bytes - session.part_size * (session.part_count - 1)
      : session.part_size;
  if (body.byteLength !== expected) throw fail('UPLOAD_SIZE_MISMATCH');
  const key = assetObjectKey(
    session.tenant_id,
    session.file_id,
    `part-${partNumber}`,
    'bin',
  );
  await (
    await rt.driver()
  ).putObject({ key, body, contentType: 'application/octet-stream' });
  const etag = sha256(body);
  const now = nowIso();
  await sql.transaction(async () => {
    await sql.run(
      'DELETE FROM upload_parts WHERE upload_session_id = ? AND part_number = ?',
      [session.id, partNumber],
    );
    await sql.run(
      `INSERT INTO upload_parts (upload_session_id, part_number, etag, checksum, bytes, object_key, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [session.id, partNumber, etag, etag, body.byteLength, key, now],
    );
    await sql.run('UPDATE upload_sessions SET status = ? WHERE id = ?', [
      'uploading',
      session.id,
    ]);
    await sql.run(
      'UPDATE files SET upload_state = ?, updated_at = ? WHERE id = ?',
      ['uploading', now, session.file_id],
    );
  });
  return { partNumber, etag, bytes: body.byteLength };
}

export async function completeUpload(
  rt: ServiceHandle,
  sessionId: string,
  input: {
    parts?: Array<{ partNumber: number; etag: string }>;
    checksum?: string;
  },
  ctx: RequestContext,
): Promise<FileRecord> {
  return rt.traced(ctx, 'upload.complete', {}, () =>
    rt.meteredUpload(ctx, (probe) =>
      rt.assembleUpload(sessionId, input, ctx, probe),
    ),
  );
}

export async function assembleUpload(
  rt: ServiceHandle,
  sessionId: string,
  input: {
    parts?: Array<{ partNumber: number; etag: string }>;
    checksum?: string;
  },
  ctx: RequestContext,
  probe?: UploadProbe,
): Promise<FileRecord> {
  const sql = await rt.db();
  const session = await rt.requireSession(sessionId, ctx.principal);
  rt.tel.setAttributes({
    'filevora.upload.mode': sessionUploadMode(session.transport),
    'filevora.file.id': session.file_id,
  });
  if (probe) {
    probe.mode = sessionUploadMode(session.transport);
    probe.startedAt = Date.parse(session.created_at);
    // Completing a verified session again returns it: not a new upload.
    probe.skip = session.status === 'verified';
  }
  if (session.status === 'verified') return rt.readFile(session.file_id, ctx);
  await rt.assertSessionOpen(session);
  if (session.transport === 's3-multipart')
    return rt.completeS3(session, input, ctx);
  const parts = await sql.all<PartRow>(
    'SELECT * FROM upload_parts WHERE upload_session_id = ? ORDER BY part_number ASC',
    [session.id],
  );
  if (parts.length !== session.part_count) throw fail('UPLOAD_PART_MISSING');
  for (let index = 0; index < session.part_count; index += 1) {
    if (parts[index]?.part_number !== index + 1)
      throw fail('UPLOAD_PART_MISSING');
  }
  if (input.parts) {
    for (const claimed of input.parts) {
      const stored = parts.find(
        (part) => part.part_number === claimed.partNumber,
      );
      if (!stored || stored.etag !== claimed.etag)
        throw fail('UPLOAD_PART_MISSING');
    }
  }
  const storedBytes = parts.reduce((sum, part) => sum + part.bytes, 0);
  if (storedBytes !== session.declared_bytes)
    throw fail('UPLOAD_SIZE_MISMATCH');
  const detected = await rt.tel.span(
    'filevora.upload.sniff',
    {},
    async (span) => {
      const prefix = await (
        await rt.driver()
      ).getObjectRange(parts[0]?.object_key ?? '', 0, 63);
      span.set({ 'filevora.bytes': prefix.byteLength });
      let sniffed = sniffMime(prefix);
      if (
        !sniffed &&
        session.declared_mime === 'text/csv' &&
        isMostlyText(prefix)
      )
        sniffed = 'text/csv';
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
    },
  );
  rt.tel.setAttributes({
    'filevora.file.kind': fileKindOf(detected),
    'filevora.bytes': storedBytes,
  });
  assertDetectedSize(
    detected,
    storedBytes,
    rt.config.safety.typeMaxBytes,
    rt.config.defaults.maxFileBytes,
  );
  const originalKey = assetObjectKey(
    session.tenant_id,
    session.file_id,
    'original',
    extensionForMime(detected),
  );
  const storage = await rt.driver();
  const assembled = await rt.tel.span(
    'filevora.upload.assemble',
    {},
    async (span) => {
      const result = await concatStored(
        storage,
        parts.map((part) => part.object_key),
        originalKey,
      );
      span.set({
        'filevora.bytes': result.bytes,
        'filevora.count': parts.length,
      });
      if (result.bytes !== session.declared_bytes)
        throw fail('UPLOAD_SIZE_MISMATCH');
      const expectedChecksum = (
        input.checksum ?? session.checksum
      )?.toLowerCase();
      if (expectedChecksum && expectedChecksum !== result.checksum) {
        if (!(await contentOwnsKey(sql, originalKey))) {
          await storage.deleteObject(originalKey);
        }
        throw fail('CHECKSUM_MISMATCH');
      }
      return result;
    },
  );
  const onDuplicate = rt.dedupOnDuplicateFromMeta(session.metadata_json);
  const now = nowIso();
  const skipQuota = await rt.shouldSkipQuotaForReturnExisting(ctx, sql, {
    fileId: session.file_id,
    ownerId: session.owner_id,
    checksum: assembled.checksum,
    bytes: assembled.bytes,
    detectedMime: detected,
    onDuplicate,
  });
  await sql.transaction(async () => {
    if (!skipQuota) {
      await rt.assertQuota(ctx, assembled.bytes, {
        sql,
        excludeFileId: session.file_id,
        mode: 'chunked',
      });
    }
    await sql.run(
      `UPDATE files SET detected_mime = ?, bytes = ?, checksum = ?, original_object_key = ?,
         upload_state = 'verified', updated_at = ? WHERE id = ?`,
      [
        detected,
        assembled.bytes,
        assembled.checksum,
        originalKey,
        now,
        session.file_id,
      ],
    );
    await sql.run('UPDATE upload_sessions SET status = ? WHERE id = ?', [
      'verified',
      session.id,
    ]);
    await rt.audit(sql, ctx.principal, session.file_id, 'upload.complete', {
      checksum: assembled.checksum,
    });
  });
  await rt.deleteUploadParts(
    storage,
    parts.map((part) => part.object_key),
  );
  if (
    await rt.acceptOriginal(
      session.file_id,
      originalKey,
      detected,
      assembled.bytes,
    )
  ) {
    const deduped = await rt.runDedupIfConfigured(
      {
        fileId: session.file_id,
        checksum: assembled.checksum,
        bytes: assembled.bytes,
        detectedMime: detected,
        tempObjectKey: originalKey,
        onDuplicate,
      },
      ctx,
    );
    if (deduped) {
      return rt.finishDedupedUpload(deduped, session.file_id, ctx, {
        detectedMime: detected,
        bytes: assembled.bytes,
        originalKey,
      });
    }
    await rt.runVerifiedUploadPlaceholder(session.file_id, {
      detectedMime: detected,
      bytes: assembled.bytes,
      originalKey,
    });
    const queued = await rt.enqueuePreset(session.file_id, detected, ctx);
    if (!queued)
      await rt.queueWebhook(session.file_id, ctx, 'upload.completed');
  }
  await rt.finishDescribe(session.file_id);
  await rt.bumpUsageCache(ctx.principal.tenantId);
  return rt.readFileAfterVerifiedUpload(session.file_id, ctx, {
    detectedMime: detected,
    bytes: assembled.bytes,
    originalKey,
  });
}

export async function abortUpload(
  rt: ServiceHandle,
  sessionId: string,
  ctx: RequestContext,
): Promise<void> {
  return rt.traced(ctx, 'upload.abort', {}, () =>
    rt.abortSession(sessionId, ctx),
  );
}

export async function abortSession(
  rt: ServiceHandle,
  sessionId: string,
  ctx: RequestContext,
): Promise<void> {
  const sql = await rt.db();
  const session = await rt.requireSession(sessionId, ctx.principal);
  rt.tel.setAttributes({ 'filevora.file.id': session.file_id });
  if (session.status === 'verified')
    throw fail('INVALID_CONFIG', {
      message: 'A verified upload cannot be aborted.',
    });
  const parts = await sql.all<PartRow>(
    'SELECT * FROM upload_parts WHERE upload_session_id = ?',
    [session.id],
  );
  const storage = await rt.driver();
  await rt.deleteUploadParts(
    storage,
    parts.map((part) => part.object_key),
  );
  const now = nowIso();
  await sql.transaction(async () => {
    await sql.run('UPDATE upload_sessions SET status = ? WHERE id = ?', [
      'aborted',
      session.id,
    ]);
    await sql.run(
      `UPDATE files SET upload_state = 'aborted', deleted_at = ?, updated_at = ? WHERE id = ?`,
      [now, now, session.file_id],
    );
    await rt.audit(sql, ctx.principal, session.file_id, 'session.abort', {});
  });
  await rt.bumpUsageCache(ctx.principal.tenantId);
}

export async function mapSession(
  rt: ServiceHandle,
  row: SessionRow,
): Promise<Upload> {
  const parts = await (
    await rt.db()
  ).all<PartRow>(
    'SELECT * FROM upload_parts WHERE upload_session_id = ? ORDER BY part_number ASC',
    [row.id],
  );
  return {
    id: row.id,
    fileId: row.file_id,
    tenantId: row.tenant_id,
    ownerId: row.owner_id,
    status: row.status as Upload['status'],
    transport:
      row.transport === 's3-multipart' ? 's3-multipart' : 'chunked-http',
    partSize: row.part_size,
    declaredBytes: row.declared_bytes,
    partCount: row.part_count,
    expiresAt: row.expires_at,
    receivedParts: parts.map(mapPart),
  };
}

export async function requireSession(
  rt: ServiceHandle,
  id: string,
  principal: Principal,
): Promise<SessionRow> {
  const row = await (
    await rt.db()
  ).get<SessionRow>(
    'SELECT * FROM upload_sessions WHERE id = ? AND tenant_id = ? AND owner_id = ?',
    [id, principal.tenantId, principal.id],
  );
  if (!row) throw fail('NOT_FOUND');
  return row;
}

export async function assertSessionOpen(
  rt: ServiceHandle,
  session: SessionRow,
): Promise<void> {
  if (session.status === 'aborted' || session.status === 'expired')
    throw fail('UPLOAD_EXPIRED');
  if (Date.parse(session.expires_at) <= Date.now()) {
    await (
      await rt.db()
    ).run('UPDATE upload_sessions SET status = ? WHERE id = ?', [
      'expired',
      session.id,
    ]);
    throw fail('UPLOAD_EXPIRED');
  }
}
