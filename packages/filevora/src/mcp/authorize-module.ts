import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fail } from '../errors/error.js';
import type { McpAuthorize, McpPolicy } from './types.js';

/**
 * `filevora mcp --authorize <module>` loader (ADR 0038, D9; experimental).
 * The specifier comes only from the operator (CLI flag), never from a tool
 * call. A path (relative to `cwd`, or absolute) or a `file:` URL; package
 * names are not resolved (as `FILEVORA_TELEMETRY_SETUP`). The module exports `authorize(input)` (named, or on a default
 * object) and optionally `policy({ principal })`.
 */

const NEEDS_AUTHORIZE =
  '--authorize module must export an authorize(input) function.';

export async function loadAuthorizeModule(
  specifier: string,
  cwd: string,
): Promise<{ authorize: McpAuthorize; policy?: McpPolicy }> {
  const target = specifier.startsWith('file:')
    ? specifier
    : pathToFileURL(path.resolve(cwd, specifier)).href;
  let loaded: Record<string, unknown>;
  try {
    loaded = (await import(/* @vite-ignore */ target)) as Record<
      string,
      unknown
    >;
  } catch {
    // Never echo the path or the loader error (it may quote file contents).
    throw fail('INVALID_CONFIG', {
      message: '--authorize module could not be loaded.',
    });
  }
  const fallback =
    loaded.default && typeof loaded.default === 'object'
      ? (loaded.default as Record<string, unknown>)
      : {};
  const authorize = loaded.authorize ?? fallback.authorize;
  const policy = loaded.policy ?? fallback.policy;
  if (typeof authorize !== 'function') {
    throw fail('INVALID_CONFIG', { message: NEEDS_AUTHORIZE });
  }
  if (policy !== undefined && typeof policy !== 'function') {
    throw fail('INVALID_CONFIG', {
      message: '--authorize module policy export must be a function.',
    });
  }
  return {
    authorize: authorize as McpAuthorize,
    ...(policy ? { policy: policy as McpPolicy } : {}),
  };
}
