/**
 * Package-scoped HLS delivery token, carried in the path:
 * `/content/hls/{token}/{subPath}`. One token authorizes every object of one
 * package, so playlists keep relative URIs and are never rewritten.
 *
 * The MAC input starts with `filevora.hls.v1.` (domain separation): an HLS
 * token never verifies as a `/content/:token` delivery token, and a delivery
 * token never verifies here.
 *
 * @experimental HLS output (ADR 0030).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { fail } from '../errors/error.js';

/** @experimental */
export interface HlsTokenClaims {
  fileId: string;
  packageId: string;
  /** Unix seconds. */
  exp: number;
  /** The file's `url_salt` when the token was signed. */
  salt: string;
  /** Visibility when signed; a visibility change invalidates the token. */
  visibility: 'private' | 'public';
}

const DOMAIN = 'filevora.hls.v1.';
/** Longest accepted token. Real tokens are about 200 characters. */
export const HLS_TOKEN_MAX_LENGTH = 1024;
const TOKEN_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function mac(secret: string, payload: string): string {
  return createHmac('sha256', secret)
    .update(DOMAIN + payload)
    .digest('base64url');
}

function malformed(message: string): never {
  throw fail('DELIVERY_MALFORMED', { message });
}

/** Sign with one secret (the first configured signing secret). */
export function signHlsToken(secret: string, claims: HlsTokenClaims): string {
  const payload = Buffer.from(
    JSON.stringify({
      v: 1,
      f: claims.fileId,
      p: claims.packageId,
      exp: claims.exp,
      s: claims.salt,
      vis: claims.visibility,
    }),
  ).toString('base64url');
  return `${payload}.${mac(secret, payload)}`;
}

/**
 * Verify against every secret (key rotation). Throws `DELIVERY_MALFORMED`,
 * `DELIVERY_BAD_SIGNATURE`, or `DELIVERY_EXPIRED`. Salt, visibility, and
 * package checks against the database are the caller's job.
 */
export function verifyHlsToken(
  token: string,
  secrets: string[],
  nowMs = Date.now(),
): HlsTokenClaims {
  if (
    typeof token !== 'string' ||
    token.length > HLS_TOKEN_MAX_LENGTH ||
    !TOKEN_RE.test(token) ||
    secrets.length === 0
  ) {
    malformed('The HLS token is not a signed payload.');
  }
  const splitAt = token.indexOf('.');
  const payload = token.slice(0, splitAt);
  const presented = Buffer.from(token.slice(splitAt + 1));
  const matched = secrets.some((secret) => {
    const expected = Buffer.from(mac(secret, payload));
    return (
      presented.length === expected.length &&
      timingSafeEqual(presented, expected)
    );
  });
  if (!matched) {
    throw fail('DELIVERY_BAD_SIGNATURE', {
      message: 'The HLS token signature does not match the signing keys.',
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    malformed('The HLS token payload is not JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    malformed('The HLS token payload is not an object.');
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.v !== 1 ||
    typeof record.f !== 'string' ||
    !record.f ||
    typeof record.p !== 'string' ||
    !record.p ||
    typeof record.s !== 'string' ||
    (record.vis !== 'private' && record.vis !== 'public') ||
    typeof record.exp !== 'number' ||
    !Number.isFinite(record.exp)
  ) {
    malformed('The HLS token is missing a claim.');
  }
  if (record.exp * 1000 < nowMs) {
    throw fail('DELIVERY_EXPIRED', { message: 'The HLS URL has expired.' });
  }
  return {
    fileId: record.f,
    packageId: record.p,
    exp: record.exp,
    salt: record.s,
    visibility: record.vis,
  };
}

/**
 * Master playlist URL. Private: `{base}/content/hls/{token}/master.m3u8`.
 * Public: `{base}/public/{fileId}/hls/master.m3u8` (no token, no expiry).
 */
export function hlsMasterUrl(input: {
  baseUrl: string;
  secret: string;
  fileId: string;
  packageId: string;
  salt: string;
  visibility: 'private' | 'public';
  exp: number;
}): string {
  const base = input.baseUrl.replace(/\/$/, '');
  if (input.visibility === 'public') {
    return `${base}/public/${encodeURIComponent(input.fileId)}/hls/master.m3u8`;
  }
  const token = signHlsToken(input.secret, {
    fileId: input.fileId,
    packageId: input.packageId,
    exp: input.exp,
    salt: input.salt,
    visibility: 'private',
  });
  return `${base}/content/hls/${token}/master.m3u8`;
}
