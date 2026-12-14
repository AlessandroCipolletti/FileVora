import { fail } from '../../errors/error.js';
import type { McpToolResult } from '../types.js';

/** A successful text-only tool result. */
export function text(value: string): McpToolResult {
  return { content: [{ type: 'text', text: value }] };
}

/** A successful result whose text is the JSON of `value`, also sent as `structuredContent`. */
export function structured(value: Record<string, unknown>): McpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: value,
  };
}

/** Fixed, handler-chosen `structuredContent.error.details` of an error (never user content). */
const errorDetails = new WeakMap<object, Record<string, unknown>>();

/** Attaches `details` to `error` (an object) for the registry's error result; returns `error`. */
export function withErrorDetails(
  error: unknown,
  details: Record<string, unknown>,
): unknown {
  if (typeof error === 'object' && error !== null)
    errorDetails.set(error, details);
  return error;
}

/** The details attached by `withErrorDetails`, if any. */
export function errorDetailsOf(
  error: unknown,
): Record<string, unknown> | undefined {
  return typeof error === 'object' && error !== null
    ? errorDetails.get(error)
    : undefined;
}

/** Throws `CANCELLED` when the client cancelled the call; checked before service work starts. */
export function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw fail('CANCELLED');
}

/**
 * A string argument, or `undefined`. Arguments are schema-validated before
 * handlers run; only own properties count (an inherited value was never
 * validated).
 */
export function stringArg(
  args: Record<string, unknown>,
  key: string,
): string | undefined {
  if (!Object.hasOwn(args, key)) return undefined;
  const value = args[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Characters removed from a model-chosen file name: controls (C0, DEL, C1),
 * bidirectional marks, embeddings, overrides and isolates (which can make
 * `invoice\u202Etxt.exe` read as `invoiceexe.txt`), line/paragraph
 * separators, zero-width space, word joiner, and BOM. ZWJ/ZWNJ stay (emoji
 * sequences, Persian and Indic text).
 */
const NAME_INVISIBLE =
  /[\p{Cc}\u061C\u200B\u200E\u200F\u2028-\u202E\u2060\u2066-\u2069\uFEFF]/gu;

/**
 * A model-chosen display name for a stored file (`create_text_file`,
 * `upload_local_file`). Stricter than HTTP because the caller is a model
 * that may relay untrusted text: invisible characters are removed, only the
 * last path component is kept, and a name that leaves nothing, `.`, or `..`
 * is refused (`INVALID_CONFIG`) instead of silently becoming `file`. Never
 * echoes the name.
 */
export function displayName(raw: string): string {
  const base = (
    raw.replace(NAME_INVISIBLE, '').split(/[/\\]/).pop() ?? ''
  ).trim();
  if (base === '' || base === '.' || base === '..') {
    throw fail('INVALID_CONFIG', {
      message:
        'name must be a file name: it is empty, . or .. once path components and invisible characters are removed.',
    });
  }
  return base;
}

/** A number argument (own property), or `undefined`. */
export function numberArg(
  args: Record<string, unknown>,
  key: string,
): number | undefined {
  if (!Object.hasOwn(args, key)) return undefined;
  const value = args[key];
  return typeof value === 'number' ? value : undefined;
}
