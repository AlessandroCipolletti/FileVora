/**
 * Package-scoped archive delivery token for `GET /content/archive/{token}`.
 * Domain separation keeps this distinct from `/content/{token}` delivery tokens.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { fail } from '../errors/error.js';

export interface ArchiveTokenClaims {
  archiveId: string;
  /** Unix seconds. */
  exp: number;
}

const DOMAIN = 'filevora.archive.v1.';
const TOKEN_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
export const ARCHIVE_TOKEN_MAX_LENGTH = 1024;

function mac(secret: string, payload: string): string {
  return createHmac('sha256', secret)
    .update(DOMAIN + payload)
    .digest('base64url');
}

function malformed(message: string): never {
  throw fail('DELIVERY_MALFORMED', { message });
}

export function signArchiveToken(
  secret: string,
  claims: ArchiveTokenClaims,
): string {
  const payload = Buffer.from(
    JSON.stringify({ a: claims.archiveId, exp: claims.exp }),
  ).toString('base64url');
  return `${payload}.${mac(secret, payload)}`;
}

export function verifyArchiveToken(
  token: string,
  secrets: string[],
  nowMs = Date.now(),
): ArchiveTokenClaims {
  if (
    typeof token !== 'string' ||
    token.length > ARCHIVE_TOKEN_MAX_LENGTH ||
    !TOKEN_RE.test(token) ||
    secrets.length === 0
  ) {
    malformed('The archive token is not a signed payload.');
  }
  const splitAt = token.indexOf('.');
  const body = token.slice(0, splitAt);
  const presented = Buffer.from(token.slice(splitAt + 1));
  const matched = secrets.some((secret) => {
    const expected = Buffer.from(mac(secret, body));
    return (
      presented.length === expected.length &&
      timingSafeEqual(presented, expected)
    );
  });
  if (!matched) {
    throw fail('DELIVERY_BAD_SIGNATURE', {
      message: 'The archive signature does not match the signing keys.',
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    malformed('The archive token payload is not JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    malformed('The archive token payload is not an object.');
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.a !== 'string' || record.a.length === 0) {
    malformed('The archive token is missing the archive id.');
  }
  if (
    typeof record.exp !== 'number' ||
    !Number.isFinite(record.exp) ||
    record.exp * 1000 < nowMs
  ) {
    throw fail('DELIVERY_EXPIRED', {
      message: 'The archive URL has expired.',
    });
  }
  return { archiveId: record.a, exp: record.exp };
}

export function archiveContentPath(
  secret: string,
  claims: ArchiveTokenClaims,
): string {
  return `/content/archive/${signArchiveToken(secret, claims)}`;
}
