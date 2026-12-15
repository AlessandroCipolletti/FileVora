import { fail } from '../errors/error.js';

export interface DecodedListCursor {
  value: string;
  id: string;
}

function cursorError(message: string): never {
  throw fail('LIST_QUERY_INVALID', { message });
}

/** Unfiltered list cursor: `value\\nid`. Existing cursors keep paging that list. */
export function encodeListCursor(value: string, id: string): string {
  return Buffer.from(`${value}\n${id}`).toString('base64url');
}

/**
 * Parent-scoped cursor for `GET /files` and `GET /folders`.
 * `parent` is the request token (`root` or a folder id), not a resolved null.
 */
export function encodeParentListCursor(
  parent: string,
  value: string,
  id: string,
): string {
  return Buffer.from(
    JSON.stringify({ v: 2, value, id, parent }),
    'utf8',
  ).toString('base64url');
}

/**
 * No `parent`: only a v1 `value\\nid` cursor. A v2 cursor is rejected.
 * With `parent`: only a v2 cursor for that same parent. A v1 cursor, or a
 * v2 cursor for a different parent, is rejected.
 */
export function decodeListCursor(
  cursor: string,
  parent?: string,
): DecodedListCursor {
  const raw = Buffer.from(cursor, 'base64url').toString('utf8');
  const versioned = readVersionedCursor(raw);
  if (versioned) {
    if (parent === undefined || versioned.parent !== parent) {
      cursorError('cursor does not match parent.');
    }
    return { value: versioned.value, id: versioned.id };
  }
  if (parent !== undefined) {
    cursorError('cursor does not match parent.');
  }
  const splitAt = raw.indexOf('\n');
  if (splitAt <= 0) {
    cursorError('cursor is not a pagination cursor from this list.');
  }
  return { value: raw.slice(0, splitAt), id: raw.slice(splitAt + 1) };
}

function readVersionedCursor(
  raw: string,
): { value: string; id: string; parent: string } | null {
  if (!raw.startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (record.v !== 2) return null;
  const parent = record.parent;
  const value = record.value;
  const id = record.id;
  if (
    typeof parent !== 'string' ||
    parent.length === 0 ||
    typeof value !== 'string' ||
    value.length === 0 ||
    typeof id !== 'string' ||
    id.length === 0
  ) {
    cursorError('cursor is not a pagination cursor from this list.');
  }
  return { value, id, parent };
}
