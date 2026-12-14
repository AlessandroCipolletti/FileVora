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

/** A number argument (own property), or `undefined`. */
export function numberArg(
  args: Record<string, unknown>,
  key: string,
): number | undefined {
  if (!Object.hasOwn(args, key)) return undefined;
  const value = args[key];
  return typeof value === 'number' ? value : undefined;
}
