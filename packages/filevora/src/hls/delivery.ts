/**
 * HLS package delivery, without HTTP types: allowlist, package lookup, and
 * redirect-or-proxy object reads. `FileService.openHlsPrivate` /
 * `openHlsPublic` add the token and visibility checks.
 *
 * @experimental HLS output (ADR 0030).
 */
import { fail } from '../errors/error.js';
import type { Sql } from '../metadata/sqlite.js';
import { LIVE_FILE_PREDICATE } from '../server/live-file.js';
import { readAll } from '../storage/stage.js';
import type { StorageDriver } from '../types/index.js';
import {
  HLS_SUBPATH_RE,
  HLS_VERSION_NAME,
  hlsContentType,
  hlsObjectKey,
} from './keys.js';
import { readHlsMetadata } from './metadata.js';

export { hlsContentType };

/** What the HTTP layer writes for one HLS request. */
export type HlsDeliveryResult =
  | { kind: 'redirect'; location: string; cacheControl: string }
  | {
      kind: 'body';
      status: 200 | 206;
      body: ReadableStream<Uint8Array> | Uint8Array;
      contentType: string;
      contentLength: number;
      contentRange?: string;
      cacheControl: string;
      acceptRanges?: 'bytes';
    };

/** `master.m3u8` and `{rendition}/index.m3u8`. */
export function isPlaylist(subPath: string): boolean {
  return subPath.endsWith('.m3u8');
}

/** Anything outside the package allowlist is `DELIVERY_NOT_FOUND`, before any lookup. */
export function assertHlsSubPath(subPath: unknown): asserts subPath is string {
  if (typeof subPath !== 'string' || !HLS_SUBPATH_RE.test(subPath)) {
    throw fail('DELIVERY_NOT_FOUND', {
      message: 'The path is not part of an HLS package.',
    });
  }
}

/** The live file and its current package, read in one query. */
export interface HlsTarget {
  fileId: string;
  tenantId: string;
  salt: string;
  visibility: 'private' | 'public';
  /** Null when the file has no ready `hls` version. */
  packageId: string | null;
}

/** Null when the file is missing, trashed, or deleted. Tenant comes from the row. */
export async function loadHlsTarget(
  sql: Sql,
  fileId: string,
): Promise<HlsTarget | null> {
  const row = await sql.get<{
    tenant_id: string;
    url_salt: string | null;
    visibility: string | null;
    metadata_json: string | null;
  }>(
    `SELECT files.tenant_id, files.url_salt, files.visibility, variants.metadata_json
     FROM files
     LEFT JOIN variants ON variants.file_id = files.id AND variants.name = ? AND variants.status = 'ready'
     WHERE files.id = ? AND ${LIVE_FILE_PREDICATE}`,
    [HLS_VERSION_NAME, fileId],
  );
  if (!row) return null;
  return {
    fileId,
    tenantId: row.tenant_id,
    salt: row.url_salt ?? '',
    visibility: row.visibility === 'public' ? 'public' : 'private',
    packageId: readHlsMetadata(row.metadata_json)?.packageId ?? null,
  };
}

export interface HlsObjectRequest {
  storage: StorageDriver;
  target: HlsTarget & { packageId: string };
  subPath: string;
  range?: { start: number; end?: number };
  /** `private` for token routes, `public` for `/public/...`. */
  scope: 'private' | 'public';
  segmentDelivery: 'redirect' | 'proxy';
  segmentUrlTtlSeconds: number;
}

/**
 * Playlists are always read through Filevora. Segments and init files are a
 * 302 to a presigned URL (`redirect`, when the driver can sign) or streamed
 * with Range support (`proxy`).
 *
 * Cache headers: playlists `private, max-age=5` / `public, max-age=60`;
 * redirects `{scope}, max-age=min(ttl - 30, 240 private | 60 public)`;
 * proxied objects `private, max-age=31536000, immutable` / `public, max-age=60`.
 */
export async function openHlsObject(
  input: HlsObjectRequest,
): Promise<HlsDeliveryResult> {
  const { storage, target, subPath, scope } = input;
  const key = hlsObjectKey(
    target.tenantId,
    target.fileId,
    target.packageId,
    subPath,
  );
  const contentType = hlsContentType(subPath);
  if (isPlaylist(subPath)) {
    if (!(await storage.headObject(key))) throw notFound();
    const body = await readAll(await storage.getObject(key));
    return {
      kind: 'body',
      status: 200,
      body,
      contentType,
      contentLength: body.byteLength,
      cacheControl:
        scope === 'public' ? 'public, max-age=60' : 'private, max-age=5',
    };
  }
  if (input.segmentDelivery === 'redirect' && storage.signDownload) {
    const ttl = input.segmentUrlTtlSeconds;
    const signed = await storage.signDownload({
      key,
      expiresInSeconds: ttl,
      contentType,
    });
    return {
      kind: 'redirect',
      location: signed.url,
      cacheControl: `${scope}, max-age=${Math.max(0, Math.min(ttl - 30, scope === 'public' ? 60 : 240))}`,
    };
  }
  const head = await storage.headObject(key);
  if (!head) throw notFound();
  const total = head.bytes;
  // Private URLs carry the package id in the token, so an object path never
  // changes content: immutable. Public paths are `/public/{fileId}/hls/...`
  // without the package id; a reprocess replaces the bytes behind the same
  // path and a visibility change must stop shared caches, so they get the
  // same short TTL as `/public/{fileId}/{version}`.
  const cacheControl =
    scope === 'public'
      ? 'public, max-age=60'
      : 'private, max-age=31536000, immutable';
  if (input.range) {
    const start = input.range.start;
    const end = Math.min(input.range.end ?? total - 1, total - 1);
    if (start < 0 || start >= total || end < start) {
      throw fail('INVALID_CONFIG', {
        message: 'The requested byte range is outside the object.',
      });
    }
    const body = await storage.getObjectRange(key, start, end);
    return {
      kind: 'body',
      status: 206,
      body,
      contentType,
      contentLength: body.byteLength,
      contentRange: `bytes ${start}-${start + body.byteLength - 1}/${total}`,
      cacheControl,
      acceptRanges: 'bytes',
    };
  }
  return {
    kind: 'body',
    status: 200,
    body: await storage.getObject(key),
    contentType,
    contentLength: total,
    cacheControl,
    acceptRanges: 'bytes',
  };
}

function notFound() {
  return fail('DELIVERY_NOT_FOUND', {
    message: 'The HLS package has no such object.',
  });
}
