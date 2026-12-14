import { createHash, randomBytes } from 'node:crypto';
import { fail } from './errors/error.js';

/** Opaque id. The prefix is for logs; it is not an authorization boundary. */
export function createId(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString('base64url')}`;
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Stable path segment for a tenant id. Not reversible to the original id. */
export function tenantPath(tenantId: string): string {
  return createHash('sha256').update(tenantId).digest('hex').slice(0, 32);
}

/**
 * Object name `{assetId}_{version}.{ext}` under the tenant prefix.
 * The asset id itself stays in the metadata database. Redis does not name files.
 */
export function assetObjectKey(
  tenantId: string,
  assetId: string,
  version: string,
  ext: string,
): string {
  const safeVersion = version.replace(/[^a-zA-Z0-9_-]/g, '');
  const safeExt = ext.replace(/^\./, '').replace(/[^a-zA-Z0-9]/g, '') || 'bin';
  return `${tenantPath(tenantId)}/${assetId}_${safeVersion}.${safeExt}`;
}

/**
 * Reject an empty content id, a slash, or the path segments `.` and `..`.
 * Same segment rule HLS uses before it accepts a package id.
 */
export function assertContentId(contentId: string): void {
  if (
    !contentId ||
    contentId.includes('/') ||
    contentId === '.' ||
    contentId === '..'
  ) {
    throw fail('INVALID_RECIPE', {
      message: 'The content id is not a valid path segment.',
    });
  }
}

/**
 * Shared object `{tenantPath}/c/{contentId}/{name}.{ext}`.
 * Content ids are `createId('cnt')`. The `c/` segment sits outside
 * `{tenantPath}/{fileId}_`, so file-prefix deletion cannot remove it.
 */
export function contentObjectKey(
  tenantId: string,
  contentId: string,
  name: string,
  ext: string,
): string {
  assertContentId(contentId);
  const safeName = name.replace(/[^a-zA-Z0-9_-]/g, '');
  const safeExt = ext.replace(/^\./, '').replace(/[^a-zA-Z0-9]/g, '') || 'bin';
  return `${tenantPath(tenantId)}/c/${contentId}/${safeName}.${safeExt}`;
}

export function extensionForMime(mime: string): string {
  const known: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/wav': 'wav',
    'application/pdf': 'pdf',
    'text/csv': 'csv',
    'application/json': 'json',
  };
  return known[mime] ?? 'bin';
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function addSeconds(iso: string, seconds: number): string {
  return new Date(Date.parse(iso) + seconds * 1000).toISOString();
}
