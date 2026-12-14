import type { ListQueryInput } from '../../server/list-query.js';
import type { SemanticSearchFilesInput } from '../../types/index.js';
import type { McpDataToolHandler } from '../types.js';
import { numberArg, stringArg, text } from './shared.js';

/**
 * `data` read tools (scope `read`, ADR 0038). The tenant, principal, and owner
 * come from `ctx.request` (server configuration or host authentication), never
 * from arguments; arguments are schema-validated before a handler runs. Text
 * output as in 1.5.0; step 03a adds structured output and projections.
 */

/**
 * Copies the declared (schema-validated) argument keys, nothing else. Own
 * properties only: an inherited value was never validated.
 */
function pick(
  args: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (Object.hasOwn(args, key) && args[key] !== undefined)
      out[key] = args[key];
  }
  return out;
}

const LIST_KEYS = [
  'type',
  'createdFrom',
  'createdTo',
  'updatedFrom',
  'updatedTo',
  'tags',
  'tagsAll',
  'tagCategory',
  'q',
  'mime',
  'filename',
  'sizeMin',
  'sizeMax',
  'durationMin',
  'durationMax',
  'widthMin',
  'heightMin',
  'status',
  'descriptionStatus',
  'visibility',
  'preset',
  'hasDescription',
  'favorited',
  'includeHidden',
  'trashed',
  'sort',
  'order',
  'limit',
  'cursor',
] as const;

const SEARCH_KEYS = [
  'query',
  'type',
  'createdFrom',
  'createdTo',
  'visibility',
  'mime',
  'tags',
  'tagsAll',
  'minScore',
  'maxResults',
  'limit',
  'cursor',
] as const;

export const readHandlers: Record<string, McpDataToolHandler> = {
  list_files: async (args, { files, request }) =>
    text(
      JSON.stringify(
        await files.list(pick(args, LIST_KEYS) as ListQueryInput, request),
      ),
    ),
  semantic_search_files: async (args, { files, request }) =>
    text(
      JSON.stringify(
        await files.semanticSearch(
          pick(args, SEARCH_KEYS) as unknown as SemanticSearchFilesInput,
          request,
        ),
      ),
    ),
  get_usage: async (args, { files, request, identity, authorizeExtra }) => {
    const requested = stringArg(args, 'ownerId');
    // Your own owner: the configured owner, else the principal (HTTP parity).
    const own = identity.ownerId ?? identity.principal.id;
    if (requested !== undefined && requested !== own) {
      await authorizeExtra('usage.read.owner');
    }
    const ownerId = requested ?? identity.ownerId;
    return text(
      JSON.stringify(
        await files.getUsage(request, {
          ...(ownerId ? { ownerId } : {}),
          ...(Object.hasOwn(args, 'fresh') && args.fresh === true
            ? { fresh: true }
            : {}),
        }),
      ),
    );
  },
  list_jobs: async (args, { files, request }) => {
    const state = stringArg(args, 'state');
    const type = stringArg(args, 'type');
    const fileId = stringArg(args, 'fileId');
    const limit = numberArg(args, 'limit');
    const cursor = stringArg(args, 'cursor');
    return text(
      JSON.stringify(
        await files.listJobs(request, {
          ...(state !== undefined ? { state: state as never } : {}),
          ...(type !== undefined ? { type } : {}),
          ...(fileId !== undefined ? { fileId } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        }),
      ),
    );
  },
  get_job: async (args, { files, request }) =>
    text(
      JSON.stringify(await files.getJob(stringArg(args, 'jobId')!, request)),
    ),
  list_events: async (args, { files, request }) => {
    const after = stringArg(args, 'after');
    const types = stringArg(args, 'types')
      ?.split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    const fileId = stringArg(args, 'fileId');
    const limit = numberArg(args, 'limit');
    return text(
      JSON.stringify(
        await files.listEvents(request, {
          ...(after !== undefined ? { after } : {}),
          ...(types && types.length > 0 ? { types } : {}),
          ...(fileId !== undefined ? { fileId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      ),
    );
  },
  get_hls_info: async (args, { files, request }) =>
    text(
      JSON.stringify(
        await files.getHlsInfo(stringArg(args, 'fileId')!, request),
      ),
    ),
};
