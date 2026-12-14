import { fail } from '../../errors/error.js';
import type { McpToolResult } from '../types.js';

/** A successful text-only tool result. */
export function text(value: string): McpToolResult {
  return { content: [{ type: 'text', text: value }] };
}

/** Throws `CANCELLED` when the client cancelled the call; checked before service work starts. */
export function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw fail('CANCELLED');
}

/**
 * The 1.5.0 `env` tool argument (a string map), or `{}`. Interim: step 02b
 * removes every `env` argument (D7).
 */
export function envArgument(
  args: Record<string, unknown>,
): Record<string, string> {
  const value = args.env;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  if (!Object.values(value).every((item) => typeof item === 'string'))
    return {};
  return value as Record<string, string>;
}
