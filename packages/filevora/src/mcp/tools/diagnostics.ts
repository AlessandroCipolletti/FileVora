import { resolveConfig } from '../../config/load.js';
import { runDoctor } from '../../diagnostics/doctor.js';
import { readManifest } from '../../manifest/index.js';
import type { McpToolHandler } from '../types.js';
import { envArgument, text } from './shared.js';

/**
 * Diagnostic tools (mode `diag`). Bodies moved unchanged from the 1.5.0
 * `stdio.ts`; step 02b removes the `env` argument and redacts the output.
 */
export const diagnosticHandlers: Record<string, McpToolHandler> = {
  manifest_lookup: async (args) => {
    const manifest = readManifest();
    const section = typeof args.section === 'string' ? args.section : '';
    if (!section) return text(JSON.stringify(manifest));
    const value = section.split('.').reduce<unknown>((current, key) => {
      if (!current || typeof current !== 'object') return undefined;
      return (current as Record<string, unknown>)[key];
    }, manifest);
    return text(JSON.stringify(value ?? null));
  },
  validate_config: async (args) =>
    text(
      JSON.stringify({
        ok: true,
        config: resolveConfig({}, envArgument(args)),
      }),
    ),
  doctor: async (args) =>
    text(JSON.stringify(await runDoctor({}, envArgument(args)))),
};
