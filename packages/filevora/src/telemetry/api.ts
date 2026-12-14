import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/**
 * Synchronous lazy loader for the optional `@opentelemetry/api` peer (ADR 0037, D2).
 *
 * The API's CJS and ESM builds share providers and context through
 * `globalThis[Symbol.for('opentelemetry.js.api.1')]`, so the CJS copy loaded
 * here sees what the host registered with its ESM copy. Tests simulate a
 * missing API with a `--require` preload that makes `Module._resolveFilename`
 * throw `MODULE_NOT_FOUND` for `@opentelemetry/*`.
 */
export type OtelApi = typeof import('@opentelemetry/api');

const API_NAME = '@opentelemetry/api';

let cached: OtelApi | null | undefined;

function requireFromHere(): NodeJS.Require {
  return createRequire(import.meta.url);
}

/** The API module, or `null` when it is not installed. Never throws, never logs. */
export function loadOtelApi(): OtelApi | null {
  if (cached !== undefined) return cached;
  try {
    cached = requireFromHere()(API_NAME) as OtelApi;
  } catch {
    cached = null;
  }
  return cached;
}

/** Whether the API resolves from Filevora, and its installed version. */
export function otelApiInfo(): { installed: boolean; version: string | null } {
  let entry: string;
  try {
    entry = requireFromHere().resolve(API_NAME);
  } catch {
    return { installed: false, version: null };
  }
  let dir = path.dirname(entry);
  for (;;) {
    try {
      const manifest = JSON.parse(
        fs.readFileSync(path.join(dir, 'package.json'), 'utf8'),
      ) as { name?: unknown; version?: unknown };
      if (manifest.name === API_NAME) {
        return {
          installed: true,
          version:
            typeof manifest.version === 'string' ? manifest.version : null,
        };
      }
    } catch {
      // No package.json at this level; keep walking up.
    }
    const parent = path.dirname(dir);
    if (parent === dir) return { installed: true, version: null };
    dir = parent;
  }
}

/** @internal tests only: forget the cached module so the next load resolves again. */
export function resetOtelApiForTests(): void {
  cached = undefined;
}
