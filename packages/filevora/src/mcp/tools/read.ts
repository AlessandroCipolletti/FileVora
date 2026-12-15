import { fail } from '../../errors/error.js';
import { parseListQuery } from '../../server/list-query.js';
import type { ListQueryInput } from '../../server/list-query.js';
import type {
  JobRecordState,
  SemanticSearchFilesInput,
} from '../../types/index.js';
import {
  type McpSummaryKind,
  projectEvent,
  projectFileDetail,
  projectFileSummary,
  projectHlsInfo,
  projectJob,
  projectUsage,
  summaryText,
} from '../project.js';
import type {
  McpDataContext,
  McpDataToolHandler,
  McpToolResult,
} from '../types.js';
import { stringArg } from './shared.js';

/**
 * `data` read tools (scope `read`, ADR 0038). The tenant, principal, and owner
 * come from `ctx.request` (server configuration or host authentication), never
 * from arguments; arguments are schema-validated before a handler runs.
 * Results are allowlisted projections (`project.ts`) in `structuredContent`;
 * the text block is a fixed summary that never contains user content (D10).
 * Every page size is capped at `mcp.maxResults` (reported in `meta.limit`).
 */

/** `mcp.maxResults` when the server config is not known (schema default). */
const DEFAULT_MAX_RESULTS = 50;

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

/**
 * The page size: the requested `limit` (or the tool default), never above
 * `mcp.maxResults` of the server configuration.
 */
function pageLimit(
  args: Record<string, unknown>,
  ctx: McpDataContext,
  fallback: number,
): number {
  const requested =
    Object.hasOwn(args, 'limit') && typeof args.limit === 'number'
      ? args.limit
      : fallback;
  return Math.max(1, Math.min(requested, maxResults(ctx)));
}

/** `mcp.maxResults` of the runtime limits (handler `limits`), else the server configuration (D16). */
function maxResults(ctx: McpDataContext): number {
  return (
    ctx.runtime.limits?.maxResults ??
    ctx.runtime.config?.mcp.maxResults ??
    (ctx.files.config as { mcp?: { maxResults?: number } } | undefined)?.mcp
      ?.maxResults ??
    DEFAULT_MAX_RESULTS
  );
}

/**
 * The semantic-search total across pages (D16: every `maxResults` argument
 * is capped by `mcp.maxResults` too): the requested value, else the
 * service default `search.maxResults`, never above `mcp.maxResults`.
 * Deterministic for the same arguments, so cursors stay valid.
 */
function searchTotal(
  args: Record<string, unknown>,
  ctx: McpDataContext,
): number {
  const configured =
    (ctx.runtime.config ?? ctx.files.config)?.search?.maxResults ??
    DEFAULT_MAX_RESULTS;
  const requested =
    Object.hasOwn(args, 'maxResults') && typeof args.maxResults === 'number'
      ? args.maxResults
      : configured;
  return Math.max(1, Math.min(requested, maxResults(ctx)));
}

/**
 * `types` of `list_events`: an array, or the 1.5.0 comma-separated string
 * (split, trimmed, empty names dropped). The string form gets the same bounds
 * as the array form (at most 20 names of at most 64 characters).
 */
function eventTypes(args: Record<string, unknown>): string[] | undefined {
  if (!Object.hasOwn(args, 'types')) return undefined;
  const raw = args.types;
  const names = Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string')
    : typeof raw === 'string'
      ? raw
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : [];
  if (names.length > 20 || names.some((name) => [...name].length > 64)) {
    throw fail('LIST_QUERY_INVALID', {
      message:
        'types accepts at most 20 event names of at most 64 characters each.',
    });
  }
  return names.length > 0 ? names : undefined;
}

/** A successful result: fixed summary text plus the structured projection. */
function result(
  kind: McpSummaryKind,
  structuredContent: Record<string, unknown>,
  count = 1,
  more = false,
): McpToolResult {
  return {
    content: [{ type: 'text', text: summaryText(kind, count, more) }],
    structuredContent,
  };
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
  'cursor',
] as const;

/** The parsed list query echoed back (D17): the filters as the service reads them, without the decoded cursor. */
function queryEcho(input: ListQueryInput, ctx: McpDataContext): object {
  const { cursor: _cursor, ...parsed } = parseListQuery(
    input,
    ctx.files.config,
  );
  return parsed;
}

export const readHandlers: Record<string, McpDataToolHandler> = {
  list_files: async (args, ctx) => {
    const limit = pageLimit(args, ctx, 20);
    const input = { ...pick(args, LIST_KEYS), limit } as ListQueryInput;
    // Same validation and error codes as GET /files (LIST_QUERY_INVALID,
    // DESCRIPTION_NOT_CONFIGURED), before the database is read.
    const query = queryEcho(input, ctx);
    const page = await ctx.files.list(input, ctx.request);
    return result(
      'files',
      {
        items: page.items.map(projectFileSummary),
        nextCursor: page.nextCursor,
        query,
        meta: { limit, untrustedContent: true },
      },
      page.items.length,
      page.nextCursor !== null,
    );
  },
  get_file: async (args, { files, request }) => {
    const record = await files.get(stringArg(args, 'fileId')!, request, {
      detailed: true,
      ...(Object.hasOwn(args, 'includeTrashed') && args.includeTrashed === true
        ? { includeTrashed: true }
        : {}),
    });
    return result('file', { file: projectFileDetail(record) });
  },
  find_duplicates: async (args, { files, request }) => {
    const fileId = stringArg(args, 'fileId')!;
    const dupes = await files.findDuplicates(fileId, request);
    return result(
      'duplicates',
      {
        items: dupes.map(projectFileSummary),
        meta: { untrustedContent: true },
      },
      dupes.length,
      false,
    );
  },
  semantic_search_files: async (args, ctx) => {
    const limit = pageLimit(args, ctx, 20);
    const page = await ctx.files.semanticSearch(
      {
        ...pick(args, SEARCH_KEYS),
        maxResults: searchTotal(args, ctx),
        limit,
      } as unknown as SemanticSearchFilesInput,
      ctx.request,
    );
    return result(
      'search',
      {
        items: page.items.map((hit) => ({
          score: hit.score,
          file: projectFileSummary(hit.file),
        })),
        nextCursor: page.nextCursor,
        meta: {
          limit,
          minScore: page.meta.minScore,
          maxResults: page.meta.maxResults,
          capped: page.meta.capped,
          untrustedContent: true,
        },
      },
      page.items.length,
      page.nextCursor !== null,
    );
  },
  get_usage: async (args, { files, request, identity, authorizeExtra }) => {
    const requested = stringArg(args, 'ownerId');
    // Your own owner: the configured owner, else the principal (HTTP parity).
    const own = identity.ownerId ?? identity.principal.id;
    if (requested !== undefined && requested !== own) {
      await authorizeExtra('usage.read.owner');
    }
    const ownerId = requested ?? identity.ownerId;
    const report = await files.getUsage(request, {
      ...(ownerId ? { ownerId } : {}),
      ...(Object.hasOwn(args, 'fresh') && args.fresh === true
        ? { fresh: true }
        : {}),
    });
    return result('usage', projectUsage(report));
  },
  list_jobs: async (args, ctx) => {
    const limit = pageLimit(args, ctx, 20);
    const state = Object.hasOwn(args, 'state')
      ? (args.state as JobRecordState | JobRecordState[] | undefined)
      : undefined;
    const type = stringArg(args, 'type');
    const fileId = stringArg(args, 'fileId');
    const since = stringArg(args, 'since');
    const cursor = stringArg(args, 'cursor');
    const page = await ctx.files.listJobs(ctx.request, {
      ...(state !== undefined ? { state } : {}),
      ...(type !== undefined ? { type } : {}),
      ...(fileId !== undefined ? { fileId } : {}),
      ...(since !== undefined ? { since } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      limit,
    });
    return result(
      'jobs',
      {
        items: page.items.map(projectJob),
        nextCursor: page.nextCursor,
        meta: { limit, untrustedContent: true },
      },
      page.items.length,
      page.nextCursor !== null,
    );
  },
  get_job: async (args, { files, request }) =>
    result('job', {
      job: projectJob(await files.getJob(stringArg(args, 'jobId')!, request)),
    }),
  list_events: async (args, ctx) => {
    const limit = pageLimit(args, ctx, 50);
    const after = stringArg(args, 'after');
    const types = eventTypes(args);
    const fileId = stringArg(args, 'fileId');
    // No `waitMs`: MCP never long-polls the event log.
    const page = await ctx.files.listEvents(ctx.request, {
      ...(after !== undefined ? { after } : {}),
      ...(types ? { types } : {}),
      ...(fileId !== undefined ? { fileId } : {}),
      limit,
    });
    return result(
      'events',
      {
        events: page.events.map(projectEvent),
        nextCursor: page.nextCursor,
        meta: { limit, untrustedContent: true },
      },
      page.events.length,
      page.nextCursor !== null,
    );
  },
  get_hls_info: async (args, { files, request }) =>
    result(
      'hls',
      projectHlsInfo(
        await files.getHlsInfo(stringArg(args, 'fileId')!, request),
      ),
    ),
};
