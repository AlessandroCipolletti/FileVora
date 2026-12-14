import { resolveConfig } from '../../config/load.js';
import { fail, isFileSdkError } from '../../errors/error.js';
import {
  descriptionsEnabled,
  parseListQuery,
  type ListQueryInput,
} from '../../server/list-query.js';
import { FileService } from '../../server/service.js';
import type { SemanticSearchFilesInput } from '../../types/index.js';
import type { McpToolHandler } from '../types.js';
import { envArgument, text, throwIfCancelled } from './shared.js';

/**
 * The nine 1.5.0 tools that take `tenantId` / `env` from the model, moved
 * unchanged from `stdio.ts` (mode `legacy`). Interim: step 02b deletes this
 * file and turns them into `data` tools with a server-configured identity.
 */

function isQueryRecord(value: unknown): value is ListQueryInput {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function tenantArgument(args: Record<string, unknown>): string {
  return typeof args.tenantId === 'string' ? args.tenantId : '';
}

/** A per-call service over `process.env` merged with the `env` argument (1.5.0 behaviour). */
async function withService<T>(
  args: Record<string, unknown>,
  signal: AbortSignal,
  run: (files: FileService) => Promise<T>,
): Promise<T> {
  throwIfCancelled(signal);
  const files = new FileService(
    resolveConfig({}, { ...process.env, ...envArgument(args) }),
  );
  try {
    return await run(files);
  } finally {
    await files.close();
  }
}

export const legacyHandlers: Record<string, McpToolHandler> = {
  list_files: async (args) => {
    const config = resolveConfig({}, envArgument(args));
    const query = isQueryRecord(args.query) ? args.query : {};
    const parsed = parseListQuery(query, config);
    return text(
      JSON.stringify({
        endpoint: 'GET /files',
        descriptions: descriptionsEnabled(config),
        query: parsed,
        trash:
          'Read trash with trashed=only or trashed=include. MCP never exposes purge or empty-trash tools.',
        examples: [
          'GET /files?type=video&tags=joyful&tagCategory=emotion&createdFrom=2026-10-01&createdTo=2026-10-31',
          'GET /files?type=audio&tagsAll=kind:speech&tagsAll=language:italian',
          'GET /files?trashed=only&sort=trashedAt&order=desc',
        ],
      }),
    );
  },
  semantic_search_files: async (args, ctx) => {
    const tenantId = tenantArgument(args);
    if (!tenantId) {
      throw fail('SEMANTIC_SEARCH_QUERY_INVALID', {
        message: 'tenantId is required: the tenant whose assets are searched.',
      });
    }
    const input: Record<string, unknown> = { ...args };
    delete input.env;
    delete input.tenantId;
    return withService(args, ctx.signal, async (files) =>
      text(
        JSON.stringify(
          await files.semanticSearch(
            input as unknown as SemanticSearchFilesInput,
            { principal: { id: 'mcp', tenantId } },
          ),
        ),
      ),
    );
  },
  describe_file: async (args) => {
    try {
      const config = resolveConfig({}, envArgument(args));
      return text(
        JSON.stringify({
          ready: Boolean(config.descriptions.apiKey),
          model: config.descriptions.model,
          describeAssets: config.descriptions.enabled,
          endpoint: 'POST /files/:fileId/describe',
          privacy:
            'When a description runs, a smaller copy of the asset is sent to Google Gemini.',
        }),
      );
    } catch (error) {
      const message = isFileSdkError(error)
        ? `${error.code}: ${error.message}`
        : 'DESCRIPTION_NOT_CONFIGURED';
      return text(JSON.stringify({ ready: false, error: message }));
    }
  },
  get_usage: async (args, ctx) => {
    const tenantId = tenantArgument(args);
    if (!tenantId) {
      throw fail('INVALID_CONFIG', {
        message: 'tenantId is required: the tenant whose usage is reported.',
      });
    }
    const ownerId = typeof args.ownerId === 'string' ? args.ownerId : undefined;
    const fresh = args.fresh === true;
    return withService(args, ctx.signal, async (files) =>
      text(
        JSON.stringify(
          await files.getUsage(
            { principal: { id: 'mcp', tenantId } },
            {
              ...(ownerId ? { ownerId } : {}),
              ...(fresh ? { fresh: true } : {}),
            },
          ),
        ),
      ),
    );
  },
  list_jobs: async (args, ctx) => {
    const tenantId = tenantArgument(args);
    if (!tenantId)
      throw fail('INVALID_CONFIG', { message: 'tenantId is required.' });
    return withService(args, ctx.signal, async (files) =>
      text(
        JSON.stringify(
          await files.listJobs(
            { principal: { id: 'mcp', tenantId } },
            {
              ...(typeof args.state === 'string'
                ? { state: args.state as never }
                : {}),
              ...(typeof args.type === 'string' ? { type: args.type } : {}),
              ...(typeof args.fileId === 'string'
                ? { fileId: args.fileId }
                : {}),
              ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
              ...(typeof args.cursor === 'string'
                ? { cursor: args.cursor }
                : {}),
            },
          ),
        ),
      ),
    );
  },
  get_job: async (args, ctx) => {
    const tenantId = tenantArgument(args);
    const jobId = typeof args.jobId === 'string' ? args.jobId : '';
    if (!tenantId || !jobId) {
      throw fail('INVALID_CONFIG', {
        message: 'tenantId and jobId are required.',
      });
    }
    return withService(args, ctx.signal, async (files) =>
      text(
        JSON.stringify(
          await files.getJob(jobId, { principal: { id: 'mcp', tenantId } }),
        ),
      ),
    );
  },
  list_events: async (args, ctx) => {
    const tenantId = tenantArgument(args);
    if (!tenantId)
      throw fail('INVALID_CONFIG', { message: 'tenantId is required.' });
    const typesRaw = typeof args.types === 'string' ? args.types : undefined;
    return withService(args, ctx.signal, async (files) =>
      text(
        JSON.stringify(
          await files.listEvents(
            { principal: { id: 'mcp', tenantId } },
            {
              ...(typeof args.after === 'string' ? { after: args.after } : {}),
              ...(typesRaw
                ? {
                    types: typesRaw
                      .split(',')
                      .map((t) => t.trim())
                      .filter(Boolean),
                  }
                : {}),
              ...(typeof args.fileId === 'string'
                ? { fileId: args.fileId }
                : {}),
              ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
            },
          ),
        ),
      ),
    );
  },
  retry_job: async (args, ctx) => {
    const tenantId = tenantArgument(args);
    const jobId = typeof args.jobId === 'string' ? args.jobId : '';
    if (!tenantId || !jobId) {
      throw fail('INVALID_CONFIG', {
        message: 'tenantId and jobId are required.',
      });
    }
    return withService(args, ctx.signal, async (files) =>
      text(
        JSON.stringify(
          await files.retryJob(jobId, { principal: { id: 'mcp', tenantId } }),
        ),
      ),
    );
  },
  get_hls_info: async (args, ctx) => {
    const tenantId = tenantArgument(args);
    const fileId = typeof args.fileId === 'string' ? args.fileId : '';
    if (!tenantId || !fileId) {
      throw fail('INVALID_CONFIG', {
        message: 'tenantId and fileId are required.',
      });
    }
    return withService(args, ctx.signal, async (files) =>
      text(
        JSON.stringify(
          await files.getHlsInfo(fileId, {
            principal: { id: 'mcp', tenantId },
          }),
        ),
      ),
    );
  },
};
