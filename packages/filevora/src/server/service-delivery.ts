import type {
  DeliveryResult,
  FileRecord,
  HlsDeliveryResult,
  HlsInfo,
  HlsUrlResult,
} from '../types/index.js';
import type { RequestContext } from './request-context.js';
import type { ServiceHandle } from './service-runtime.js';
import { HLS_MIME } from '../hls/keys.js';
import { LIVE_FILE_PREDICATE } from './live-file.js';
import {
  NOOP_SPAN,
  type Telemetry,
  type TelemetrySpan,
} from '../telemetry/index.js';
import {
  assertHlsSubPath,
  type HlsTarget,
  isPlaylist,
  loadHlsTarget,
  openHlsObject,
} from '../hls/delivery.js';
import {
  deliveryCacheKey,
  invalidateDeliveryCache,
  readDeliveryCache,
  writeDeliveryCache,
} from '../security/delivery-cache.js';
import { fail } from '../errors/error.js';
import { hlsMasterUrl, verifyHlsToken } from '../security/hls-token.js';
import {
  hlsVersionDetails,
  loadVariants,
  mapFile,
  quietSegment,
  servedBytes,
} from './service-helpers.js';
import { nowIso } from '../ids.js';
import {
  plainDeliveryPath,
  safeDownloadName,
  verifyDeliveryToken,
  versionTokenName,
} from '../security/delivery.js';
import { readHlsMetadata } from '../hls/metadata.js';
import { toAssetInfo } from './asset-info.js';
import { type FileRow, NO_HLS, type OpenedContent } from './service-model.js';
import { versionMetadataSelect } from '../metadata/version-columns.js';

export async function getDeliveryUrls(
  rt: ServiceHandle,
  fileId: string,
  input: { expiresInSeconds?: number; baseUrl: string; proxy?: boolean },
  ctx: RequestContext,
): Promise<DeliveryResult> {
  return rt.traced(
    ctx,
    'delivery.sign',
    () => ({ 'filevora.file.id': fileId }),
    () => rt.mintDeliveryUrls(fileId, input, ctx),
  );
}

export async function mintDeliveryUrls(
  rt: ServiceHandle,
  fileId: string,
  input: { expiresInSeconds?: number; baseUrl: string; proxy?: boolean },
  ctx: RequestContext,
): Promise<DeliveryResult> {
  const record = await rt.readFile(fileId, ctx);
  if (record.uploadState !== 'verified' || !record.checksum)
    throw fail('NOT_FOUND');
  await (
    await rt.db()
  )
    .run('UPDATE files SET last_accessed_at = ?, updated_at = ? WHERE id = ?', [
      nowIso(),
      nowIso(),
      record.id,
    ])
    .catch(() => undefined);
  const ttl = input.expiresInSeconds ?? rt.config.delivery.urlTtlSeconds;
  if (ttl < 30 || ttl > 86_400)
    throw fail('INVALID_CONFIG', {
      message: 'Delivery TTL is outside the allowed range.',
    });
  const row = await (
    await rt.db()
  ).get<FileRow>('SELECT * FROM files WHERE id = ?', [record.id]);
  const salt = row?.url_salt ?? '';
  const visibility = row?.visibility === 'public' ? 'public' : 'private';
  const cacheKey = deliveryCacheKey({
    tenantId: record.tenantId,
    assetId: record.id,
    salt,
    audience: `${visibility}:${input.proxy ? 'proxy' : 'direct'}:${ttl}`,
  });
  const cacheable = record.processingState === 'ready';
  const cached = cacheable
    ? await readDeliveryCache<DeliveryResult>(cacheKey)
    : null;
  rt.tel.setAttributes({ 'filevora.delivery.cache_hit': Boolean(cached) });
  if (cached) return cached;
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const base = input.baseUrl.replace(/\/$/, '');
  const signed = (version: string) =>
    `${base}${rt.contentPath(record.id, version, salt, exp)}`;
  let originalUrl =
    visibility === 'public'
      ? `${base}${plainDeliveryPath(record.id, '_original')}`
      : signed('original');
  if (!input.proxy && visibility === 'private') {
    const storage = await rt.s3();
    if (row?.original_object_key && storage.signDownload) {
      // S3 cannot revoke an already-issued presigned URL before TTL expiry.
      // Trash rotates url_salt + drops the delivery cache for HMAC/proxy/public;
      // hosts that need instant revocation should mint with proxy: true.
      const presigned = await storage.signDownload({
        key: row.original_object_key,
        expiresInSeconds: ttl,
        contentType: record.detectedMime ?? record.declaredMime,
        fileName: record.originalName,
      });
      originalUrl = presigned.url;
    }
  }
  const variants: DeliveryResult['variants'] = {};
  for (const variant of await loadVariants(await rt.db(), record.id)) {
    if (variant.status !== 'ready') continue;
    if (variant.name === 'hls' && variant.hls) {
      // The package is served under its own token route; relative playlist
      // URIs resolve below the master URL. Longer TTL: the token sits in
      // every segment URL during playback.
      const hlsExp =
        Math.floor(Date.now() / 1000) +
        (input.expiresInSeconds ?? rt.config.hls.urlTtlSeconds);
      variants[variant.name] = {
        url: hlsMasterUrl({
          baseUrl: base,
          secret: rt.signingKeys()[0] ?? '',
          fileId: record.id,
          packageId: variant.hls.packageId,
          salt,
          visibility,
          exp: hlsExp,
        }),
        expiresAt: new Date(hlsExp * 1000).toISOString(),
        mimeType: variant.mimeType,
        bytes: variant.bytes,
        variantId: variant.id,
        ...(variant.width ? { width: variant.width } : {}),
        ...(variant.height ? { height: variant.height } : {}),
        hls: variant.hls,
      };
      continue;
    }
    variants[variant.name] = {
      url:
        visibility === 'public'
          ? `${base}${plainDeliveryPath(record.id, variant.name)}`
          : signed(variant.name),
      expiresAt: new Date(exp * 1000).toISOString(),
      mimeType: variant.mimeType,
      bytes: variant.bytes,
      variantId: variant.id,
      ...(variant.width ? { width: variant.width } : {}),
      ...(variant.height ? { height: variant.height } : {}),
    };
  }
  const original = {
    url: originalUrl,
    expiresAt: new Date(exp * 1000).toISOString(),
    mimeType: record.detectedMime ?? record.declaredMime,
    bytes: row?.bytes ?? record.bytes,
  };
  const versions = {
    _original: original,
    ...variants,
  };
  const info = toAssetInfo(record, { detailed: true, originalUrl });
  for (const [name, version] of Object.entries(info.versions)) {
    if (name !== '_original' && version.status !== 'ready') {
      delete info.versions[name];
    }
  }
  for (const [name, target] of Object.entries(versions)) {
    const version = info.versions[name];
    if (version) version.url = target.url;
  }
  const result = {
    id: record.id,
    fileId: record.id,
    status: record.processingState,
    original,
    variants,
    versions,
    info,
  };
  if (cacheable) await writeDeliveryCache(cacheKey, result, Math.min(ttl, 300));
  return result;
}

export async function openOriginal(
  rt: ServiceHandle,
  token: string,
  range?: { start: number; end?: number },
  ip?: string,
): Promise<OpenedContent> {
  // Telemetry (ADR 0037): one `filevora.delivery.serve` span, the HTTP
  // handler's when it is active. Never the token, IP, or filename.
  const tel = rt.tel;
  if (!tel.active) return rt.readOriginal(token, range, ip, NOOP_SPAN);
  return tel.serveSpan('content', {}, async (span) => {
    const opened = await rt.readOriginal(token, range, ip, span);
    if (span.recording) span.set(servedBytes(opened, range));
    return opened;
  });
}

export async function readOriginal(
  rt: ServiceHandle,
  token: string,
  range: { start: number; end?: number } | undefined,
  ip: string | undefined,
  span: TelemetrySpan,
): Promise<OpenedContent> {
  const claims = verifyDeliveryToken(token, rt.signingKeys());
  if (span.recording) {
    span.set({
      'filevora.file.id': claims.fileId,
      'filevora.delivery.kind':
        claims.disposition === 'inline' ? 'proxy' : 'content',
    });
  }
  if (claims.ip && claims.ip !== ip) {
    throw fail('DELIVERY_IP_DENIED', {
      message: `This URL is bound to ${claims.ip}.`,
    });
  }
  const text = await rt.openTextContent(claims);
  if (text) return text;
  const opened = await rt.readDeliveredObject(
    claims.fileId,
    claims.version,
    claims.salt,
  );
  const storage = await rt.driver();
  if (range) {
    const start = range.start;
    const end = range.end ?? opened.total - 1;
    rt.assertRange(start, end, opened.total);
    const body = await storage.getObjectRange(opened.objectKey, start, end);
    return {
      ...opened,
      body,
      start,
      end,
      fileName: claims.download ?? opened.fileName,
      disposition: claims.disposition ?? 'attachment',
    };
  }
  const stream = await storage.getObject(opened.objectKey);
  return {
    ...opened,
    body: stream,
    start: 0,
    end: opened.total - 1,
    fileName: claims.download ?? opened.fileName,
    disposition: claims.disposition ?? 'attachment',
  };
}

export async function openPublic(
  rt: ServiceHandle,
  assetId: string,
  version: string,
  range?: { start: number; end?: number },
): Promise<OpenedContent> {
  const tel = rt.tel;
  if (!tel.active) return rt.readPublic(assetId, version, range);
  return tel.serveSpan(
    'public',
    () => ({ 'filevora.file.id': assetId }),
    async (span) => {
      const opened = await rt.readPublic(assetId, version, range);
      if (span.recording) span.set(servedBytes(opened, range));
      return opened;
    },
  );
}

export async function readPublic(
  rt: ServiceHandle,
  assetId: string,
  version: string,
  range: { start: number; end?: number } | undefined,
): Promise<OpenedContent> {
  const sql = await rt.db();
  const row = await sql.get<FileRow>(
    `SELECT * FROM files WHERE id = ? AND ${LIVE_FILE_PREDICATE}`,
    [assetId],
  );
  if (!row || row.visibility !== 'public') {
    throw fail('DELIVERY_PRIVATE', {
      message: 'A missing or private asset is not served from /public.',
    });
  }
  const opened = await rt.readDeliveredObject(
    assetId,
    versionTokenName(version),
    row.url_salt ?? '',
    true,
  );
  const storage = await rt.driver();
  if (range) {
    const start = range.start;
    const end = range.end ?? opened.total - 1;
    rt.assertRange(start, end, opened.total);
    const body = await storage.getObjectRange(opened.objectKey, start, end);
    return { ...opened, body, start, end };
  }
  const stream = await storage.getObject(opened.objectKey);
  return { ...opened, body: stream, start: 0, end: opened.total - 1 };
}

/**
 * @experimental HLS output (ADR 0030). One object of a private HLS package,
 * for `GET /content/hls/{token}/{subPath}`. The token names the file and
 * package; the tenant comes from the file row. Salt, visibility, or package
 * changes since signing give `DELIVERY_REVOKED`. Only `master.m3u8` updates
 * `last_accessed_at`.
 */
export async function openHlsPrivate(
  rt: ServiceHandle,
  token: string,
  subPath: string,
  range?: { start: number; end?: number },
): Promise<HlsDeliveryResult> {
  const tel = rt.tel;
  if (!tel.active) {
    return rt.openHlsByToken(token, subPath, range, NOOP_SPAN);
  }
  if (quietSegment(tel, subPath)) {
    return tel.suppressed(() =>
      rt.openHlsByToken(token, subPath, range, NOOP_SPAN),
    );
  }
  return rt.serveHlsTraced(tel, subPath, range, null, (span) =>
    rt.openHlsByToken(token, subPath, range, span),
  );
}

export async function openHlsByToken(
  rt: ServiceHandle,
  token: string,
  subPath: string,
  range: { start: number; end?: number } | undefined,
  span: TelemetrySpan,
): Promise<HlsDeliveryResult> {
  assertHlsSubPath(subPath);
  const claims = verifyHlsToken(token, rt.signingKeys());
  if (span.recording) span.set({ 'filevora.file.id': claims.fileId });
  const target = await loadHlsTarget(await rt.db(), claims.fileId);
  if (!target) throw fail('DELIVERY_NOT_FOUND');
  if (target.salt !== claims.salt || target.visibility !== claims.visibility) {
    throw fail('DELIVERY_REVOKED');
  }
  if (!target.packageId) throw fail('DELIVERY_NOT_FOUND');
  if (target.packageId !== claims.packageId) {
    throw fail('DELIVERY_REVOKED', {
      message: 'The HLS package was replaced. Request a new URL.',
    });
  }
  return rt.serveHls(
    { ...target, packageId: target.packageId },
    subPath,
    range,
    'private',
  );
}

/**
 * @experimental HLS output (ADR 0030). One object of a public file's current
 * HLS package, for `GET /public/{fileId}/hls/{subPath}`. Private or missing
 * files give `DELIVERY_PRIVATE`, like `/public/{fileId}/{version}`.
 */
export async function openHlsPublic(
  rt: ServiceHandle,
  fileId: string,
  subPath: string,
  range?: { start: number; end?: number },
): Promise<HlsDeliveryResult> {
  const tel = rt.tel;
  if (!tel.active) return rt.openHlsByFile(fileId, subPath, range);
  if (quietSegment(tel, subPath)) {
    return tel.suppressed(() => rt.openHlsByFile(fileId, subPath, range));
  }
  return rt.serveHlsTraced(tel, subPath, range, fileId, () =>
    rt.openHlsByFile(fileId, subPath, range),
  );
}

/**
 * `filevora.delivery.serve` span for one HLS object (D14): playlists always,
 * segments and init files only with `telemetry.segmentSpans` (otherwise the
 * callers run them suppressed through `quietSegment`, no span and no child
 * spans). Applies to direct SDK calls as well as the HTTP routes.
 */
export function serveHlsTraced(
  rt: ServiceHandle,
  tel: Telemetry,
  subPath: unknown,
  range: { start: number; end?: number } | undefined,
  fileId: string | null,
  run: (span: TelemetrySpan) => Promise<HlsDeliveryResult>,
): Promise<HlsDeliveryResult> {
  const playlist = typeof subPath === 'string' && isPlaylist(subPath);
  return tel.serveSpan(
    playlist ? 'hls_playlist' : 'hls_segment',
    () => ({ 'filevora.file.id': fileId }),
    async (span) => {
      const result = await run(span);
      if (span.recording && result.kind === 'body') {
        span.set({
          'filevora.delivery.range': Boolean(range) && !playlist,
          'filevora.bytes': result.contentLength,
        });
      }
      return result;
    },
  );
}

export async function openHlsByFile(
  rt: ServiceHandle,
  fileId: string,
  subPath: string,
  range: { start: number; end?: number } | undefined,
): Promise<HlsDeliveryResult> {
  assertHlsSubPath(subPath);
  const target = await loadHlsTarget(await rt.db(), fileId);
  if (!target || target.visibility !== 'public') {
    throw fail('DELIVERY_PRIVATE', {
      message: 'A missing or private asset is not served from /public.',
    });
  }
  if (!target.packageId) throw fail('DELIVERY_NOT_FOUND');
  return rt.serveHls(
    { ...target, packageId: target.packageId },
    subPath,
    range,
    'public',
  );
}

/**
 * @experimental HLS output (ADR 0030). Master playlist URL of the file's
 * current HLS package. Private files get a package-scoped token in the path
 * that lasts `expiresIn` seconds (default `hls.urlTtlSeconds`, 30..86400);
 * public files get the `/public/{fileId}/hls/master.m3u8` path. Does not
 * update `last_accessed_at` (the master fetch does).
 */
export async function getHlsUrl(
  rt: ServiceHandle,
  fileId: string,
  options: { expiresIn?: number; baseUrl?: string } = {},
  ctx: RequestContext,
): Promise<HlsUrlResult> {
  return rt.traced(
    ctx,
    'delivery.sign',
    () => ({
      'filevora.file.id': fileId,
      'filevora.delivery.kind': 'hls_playlist',
    }),
    () => rt.signHlsUrl(fileId, options, ctx),
  );
}

export async function signHlsUrl(
  rt: ServiceHandle,
  fileId: string,
  options: { expiresIn?: number; baseUrl?: string },
  ctx: RequestContext,
): Promise<HlsUrlResult> {
  const record = await rt.readFile(fileId, ctx);
  const target = await loadHlsTarget(await rt.db(), record.id);
  if (!target?.packageId) throw fail('NOT_FOUND', { message: NO_HLS });
  const ttl = options.expiresIn ?? rt.config.hls.urlTtlSeconds;
  if (!Number.isInteger(ttl) || ttl < 30 || ttl > 86_400) {
    throw fail('INVALID_CONFIG', {
      message: 'Delivery TTL is outside the allowed range.',
    });
  }
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const url = hlsMasterUrl({
    baseUrl: options.baseUrl ?? rt.config.publicBaseUrl ?? 'http://localhost',
    secret: rt.signingKeys()[0] ?? '',
    fileId: record.id,
    packageId: target.packageId,
    salt: target.salt,
    visibility: target.visibility,
    exp,
  });
  return {
    fileId: record.id,
    url,
    expiresAt:
      target.visibility === 'public'
        ? null
        : new Date(exp * 1000).toISOString(),
    packageId: target.packageId,
  };
}

/** @experimental HLS output (ADR 0030). Package metadata, without URLs or keys. */
export async function getHlsInfo(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
): Promise<HlsInfo> {
  return rt.traced(
    ctx,
    'file.read',
    () => ({ 'filevora.file.id': fileId }),
    () => rt.readHlsInfo(fileId, ctx),
  );
}

export async function readHlsInfo(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
): Promise<HlsInfo> {
  const record = await rt.readFile(fileId, ctx);
  const sql = await rt.db();
  const row = await sql.get<{
    bytes: number;
    duration_ms: number | null;
    created_at: string;
    metadata_json: string | null;
  }>(
    `SELECT bytes, duration_ms, created_at, ${await versionMetadataSelect(sql)} FROM variants
       WHERE file_id = ? AND name = 'hls' AND status = 'ready'`,
    [record.id],
  );
  const details = row ? hlsVersionDetails(row.metadata_json) : null;
  if (!row || !details) throw fail('NOT_FOUND', { message: NO_HLS });
  return {
    fileId: record.id,
    ...details,
    bytes: row.bytes,
    segmentCount: readHlsMetadata(row.metadata_json)?.segmentCount ?? 0,
    durationMs: row.duration_ms ?? null,
    createdAt: row.created_at,
  };
}

export async function serveHls(
  rt: ServiceHandle,
  target: HlsTarget & { packageId: string },
  subPath: string,
  range: { start: number; end?: number } | undefined,
  scope: 'private' | 'public',
): Promise<HlsDeliveryResult> {
  const result = await openHlsObject({
    storage: await rt.driver(),
    target,
    subPath,
    ...(range ? { range } : {}),
    scope,
    segmentDelivery: rt.config.hls.segmentDelivery,
    segmentUrlTtlSeconds: rt.config.hls.segmentUrlTtlSeconds,
  });
  // One write per playback session, not per segment.
  if (subPath === 'master.m3u8') await rt.touchAccess(target.fileId);
  return result;
}

export async function signUrl(
  rt: ServiceHandle,
  assetId: string,
  options: {
    version?: string;
    expiresIn?: number;
    download?: string;
    ip?: string;
    baseUrl?: string;
    disposition?: 'inline' | 'attachment';
  },
  ctx: RequestContext,
): Promise<{ url: string; expiresAt: string }> {
  // `download` (a filename) and `ip` go into the token, never into telemetry.
  return rt.traced(
    ctx,
    'delivery.sign',
    () => ({ 'filevora.file.id': assetId }),
    () => rt.signContentUrl(assetId, options, ctx),
  );
}

export async function signContentUrl(
  rt: ServiceHandle,
  assetId: string,
  options: Parameters<ServiceHandle['signUrl']>[1],
  ctx: RequestContext,
): Promise<{ url: string; expiresAt: string }> {
  await rt.readFile(assetId, ctx);
  const row = await (
    await rt.db()
  ).get<FileRow>('SELECT * FROM files WHERE id = ?', [assetId]);
  if (!row) throw fail('DELIVERY_NOT_FOUND');
  const ttl = options.expiresIn ?? rt.config.delivery.urlTtlSeconds;
  if (ttl < 30 || ttl > 86_400) {
    throw fail('INVALID_CONFIG', {
      message: 'Delivery TTL is outside the allowed range.',
    });
  }
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const pathName = rt.contentPath(
    assetId,
    versionTokenName(options.version ?? '_original'),
    row.url_salt ?? '',
    exp,
    options.download,
    options.ip,
    options.disposition,
  );
  await rt.touchAccess(assetId);
  const base = (
    options.baseUrl ??
    rt.config.publicBaseUrl ??
    'http://localhost'
  ).replace(/\/$/, '');
  return {
    url: `${base}${pathName}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

/** Always an HMAC URL on this service, never an S3 presign. */
export async function signProxyUrl(
  rt: ServiceHandle,
  assetId: string,
  options: { version?: string; expiresIn?: number; baseUrl?: string } = {},
  ctx: RequestContext,
): Promise<{ url: string; expiresAt: string }> {
  return rt.traced(
    ctx,
    'delivery.sign',
    () => ({
      'filevora.file.id': assetId,
      'filevora.delivery.kind': 'proxy',
    }),
    () =>
      rt.signContentUrl(assetId, { ...options, disposition: 'inline' }, ctx),
  );
}

export async function mintDownloadTicket(
  rt: ServiceHandle,
  assetId: string,
  options: {
    version?: string;
    filename?: string;
    expiresIn?: number;
    baseUrl?: string;
  } = {},
  ctx: RequestContext,
): Promise<{ url: string; expiresAt: string }> {
  // The `filename` option goes into the token claims only.
  return rt.traced(
    ctx,
    'delivery.sign',
    () => ({
      'filevora.file.id': assetId,
      'filevora.delivery.kind': 'content',
    }),
    () => rt.signDownloadTicket(assetId, options, ctx),
  );
}

export async function signDownloadTicket(
  rt: ServiceHandle,
  assetId: string,
  options: NonNullable<Parameters<ServiceHandle['mintDownloadTicket']>[1]>,
  ctx: RequestContext,
): Promise<{ url: string; expiresAt: string }> {
  const record = await rt.readFile(assetId, ctx);
  const ttl = options.expiresIn ?? 120;
  if (ttl < 30 || ttl > 600) {
    throw fail('INVALID_CONFIG', {
      message: 'Download tickets last between 30 and 600 seconds.',
    });
  }
  return rt.signContentUrl(
    assetId,
    {
      version: options.version,
      expiresIn: ttl,
      download: options.filename ?? record.originalName,
      baseUrl: options.baseUrl,
      disposition: 'attachment',
    },
    ctx,
  );
}

export async function revokeUrls(
  rt: ServiceHandle,
  assetId: string,
  ctx: RequestContext,
): Promise<{ fileId: string; revoked: true }> {
  return rt.traced(
    ctx,
    'delivery.revoke',
    () => ({ 'filevora.file.id': assetId }),
    () => rt.rotateUrlSalt(assetId, ctx),
  );
}

export async function rotateUrlSalt(
  rt: ServiceHandle,
  assetId: string,
  ctx: RequestContext,
): Promise<{ fileId: string; revoked: true }> {
  await rt.readFile(assetId, ctx);
  await (
    await rt.db()
  ).run('UPDATE files SET url_salt = ?, updated_at = ? WHERE id = ?', [
    rt.freshSalt(),
    nowIso(),
    assetId,
  ]);
  await invalidateDeliveryCache(ctx.principal.tenantId, assetId);
  return { fileId: assetId, revoked: true };
}

export async function openTextContent(
  rt: ServiceHandle,
  claims: ReturnType<typeof verifyDeliveryToken>,
): Promise<OpenedContent | null> {
  if (claims.version !== 'original' && claims.version !== '_original') {
    return null;
  }
  const row = await (
    await rt.db()
  ).get<FileRow>(
    `SELECT * FROM files WHERE id = ? AND ${LIVE_FILE_PREDICATE}`,
    [claims.fileId],
  );
  if (!row?.text_content) return null;
  if ((row.url_salt ?? '') !== claims.salt) throw fail('DELIVERY_REVOKED');
  const body = new TextEncoder().encode(row.text_content);
  return {
    record: await mapFile(await rt.db(), row),
    body,
    start: 0,
    end: Math.max(0, body.byteLength - 1),
    total: body.byteLength,
    contentType: 'text/plain; charset=utf-8',
    fileName: claims.download ?? safeDownloadName(row.original_name),
    disposition: claims.disposition ?? 'attachment',
  };
}

export async function readDeliveredObject(
  rt: ServiceHandle,
  assetId: string,
  version: string,
  salt: string,
  skipSalt = false,
): Promise<{
  record: FileRecord;
  objectKey: string;
  total: number;
  contentType: string;
  fileName: string;
}> {
  const sql = await rt.db();
  const row = await sql.get<FileRow>(
    `SELECT * FROM files WHERE id = ? AND ${LIVE_FILE_PREDICATE}`,
    [assetId],
  );
  if (!row?.original_object_key) throw fail('DELIVERY_NOT_FOUND');
  if (!skipSalt && (row.url_salt ?? '') !== salt) {
    throw fail('DELIVERY_REVOKED');
  }
  let objectKey = row.original_object_key;
  let total = row.bytes;
  let contentType = row.detected_mime ?? row.declared_mime;
  if (version !== 'original' && version !== '_original') {
    const variant =
      (await sql.get<{
        storage_key: string;
        bytes: number;
        mime: string;
        name: string;
      }>(
        `SELECT storage_key, bytes, mime, name FROM variants WHERE file_id = ? AND name = ? AND status = 'ready'`,
        [assetId, version],
      )) ??
      (await sql.get<{
        storage_key: string;
        bytes: number;
        mime: string;
        name: string;
      }>(
        `SELECT storage_key, bytes, mime, name FROM variants WHERE id = ? AND file_id = ? AND status = 'ready'`,
        [version, assetId],
      ));
    if (!variant) throw fail('DELIVERY_NOT_FOUND');
    if (variant.name === 'hls' && variant.mime === HLS_MIME) {
      // A lone master playlist is useless without its package route. The
      // HTTP adapter turns `hlsPackage` into a redirect for `/public/{id}/hls`.
      throw fail('DELIVERY_NOT_FOUND', {
        message: 'Use files.getHlsUrl() or versions.hls.url for HLS.',
        context: { hlsPackage: true },
      });
    }
    if (!variant.storage_key) throw fail('DELIVERY_NOT_FOUND');
    objectKey = variant.storage_key;
    total = variant.bytes;
    contentType = variant.mime;
  }
  await rt.touchAccess(assetId);
  return {
    record: await mapFile(sql, row),
    objectKey,
    total,
    contentType,
    fileName: safeDownloadName(row.original_name),
  };
}
