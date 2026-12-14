import { redactConfig } from '../../config/load.js';
import { runDoctor } from '../../diagnostics/doctor.js';
import { fail, isFileSdkError } from '../../errors/error.js';
import { readManifest } from '../../manifest/index.js';
import { redactReport } from '../../redact.js';
import {
  descriptionsEnabled,
  parseListQuery,
  type ListQueryInput,
} from '../../server/list-query.js';
import type { McpRuntime, McpToolHandler } from '../types.js';
import { structured } from './shared.js';

/**
 * Diagnostic tools (mode `diag`, ADR 0038 D7/D21). They take no identity and
 * no config argument: they check the server's own configuration
 * (`runtime.config`, resolved from the process environment and CLI flags), and
 * every config-shaped output is redacted.
 */

function isQueryRecord(value: unknown): value is ListQueryInput {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** The server config, or the redacted reason it did not resolve. */
function serverConfig(runtime: McpRuntime) {
  if (runtime.config) return runtime.config;
  throw fail('INVALID_CONFIG', {
    message:
      runtime.configError?.message ??
      'The MCP server configuration did not resolve. Run validate_config.',
  });
}

export const diagnosticHandlers: Record<string, McpToolHandler> = {
  manifest_lookup: async (args) => {
    const manifest = readManifest();
    const section = typeof args.section === 'string' ? args.section : '';
    if (!section) return structured({ section: null, value: manifest });
    // Own properties only: `constructor`, `__proto__`, `toString` never
    // walk into prototypes (they would return functions or Object.prototype).
    const value = section.split('.').reduce<unknown>((current, key) => {
      if (!current || typeof current !== 'object') return undefined;
      return Object.hasOwn(current, key)
        ? (current as Record<string, unknown>)[key]
        : undefined;
    }, manifest);
    // Text keeps the 1.5.0 shape (the section value itself).
    return {
      content: [{ type: 'text', text: JSON.stringify(value ?? null) }],
      structuredContent: { section, value: value ?? null },
    };
  },
  validate_config: async (_args, { runtime }) => {
    if (runtime.config) {
      return structured({
        ok: true,
        config: redactConfig(runtime.config) as Record<string, unknown>,
      });
    }
    return structured({
      ok: false,
      error: runtime.configError ?? {
        code: 'INVALID_CONFIG',
        message: 'The MCP server configuration did not resolve.',
      },
    });
  },
  doctor: async (_args, { runtime }) => {
    const report = await runDoctor(runtime.options, runtime.env);
    // Unbounded variant of redactValue: a doctor report has more than 40 checks.
    return structured(redactReport(report) as Record<string, unknown>);
  },
  validate_list_query: async (args, { runtime }) => {
    const config = serverConfig(runtime);
    const query = isQueryRecord(args.query) ? args.query : {};
    const parsed = parseListQuery(query, config);
    return structured({
      endpoint: 'GET /files',
      descriptions: descriptionsEnabled(config),
      query: parsed as unknown as Record<string, unknown>,
      trash:
        'Read trash with trashed=only or trashed=include. MCP never exposes purge or empty-trash tools.',
      examples: [
        'GET /files?type=video&tags=joyful&tagCategory=emotion&createdFrom=2026-10-01&createdTo=2026-10-31',
        'GET /files?type=audio&tagsAll=kind:speech&tagsAll=language:italian',
        'GET /files?trashed=only&sort=trashedAt&order=desc',
      ],
    });
  },
  descriptions_status: async (_args, { runtime }) => {
    try {
      const config = serverConfig(runtime);
      return structured({
        ready: Boolean(config.descriptions.apiKey),
        model: config.descriptions.model,
        describeAssets: config.descriptions.enabled,
        endpoint: 'POST /files/:fileId/describe',
        privacy:
          'When a description runs, a smaller copy of the asset is sent to Google Gemini.',
      });
    } catch (error) {
      const message = isFileSdkError(error)
        ? `${error.code}: ${error.message}`
        : 'DESCRIPTION_NOT_CONFIGURED';
      return structured({ ready: false, error: message });
    }
  },
};
