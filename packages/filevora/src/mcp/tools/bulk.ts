import { fail } from '../../errors/error.js';
import { bulkGateOperation } from '../../bulk/authorize.js';
import type {
  BulkInput,
  BulkOperation,
  BulkResult,
  Visibility,
} from '../../types/index.js';
import type { McpDataToolHandler, McpToolResult } from '../types.js';
import { stringArg } from './shared.js';

function attrsArg(
  args: Record<string, unknown>,
): Record<string, string> | undefined {
  if (!Object.hasOwn(args, 'attrs')) return undefined;
  const value = args.attrs;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const attrs: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') attrs[key] = item;
  }
  return attrs;
}

function tagsArg(
  args: Record<string, unknown>,
): Array<{ tag: string; category?: string }> {
  const value = Object.hasOwn(args, 'tags') ? args.tags : undefined;
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    if (!item || typeof item !== 'object') return [];
    const record = item as { tag?: unknown; category?: unknown };
    if (typeof record.tag !== 'string') return [];
    return [
      {
        tag: record.tag,
        ...(typeof record.category === 'string'
          ? { category: record.category }
          : {}),
      },
    ];
  });
}

/** MCP cap for `bulk_update_files` (ADR 0040). */
export const MCP_BULK_UPDATE_MAX_FILES = 100;

function result(payload: Record<string, unknown>): McpToolResult {
  const succeeded =
    typeof payload.succeeded === 'number' ? payload.succeeded : 0;
  const failed = typeof payload.failed === 'number' ? payload.failed : 0;
  return {
    content: [
      {
        type: 'text',
        text: `Bulk update finished: ${succeeded} succeeded, ${failed} failed.`,
      },
    ],
    structuredContent: payload,
  };
}

function fileIdsArg(args: Record<string, unknown>): string[] {
  const raw = args.fileIds;
  if (!Array.isArray(raw)) {
    throw fail('INVALID_CONFIG', {
      message: 'fileIds must be a non-empty array.',
    });
  }
  const ids = raw.filter(
    (id): id is string => typeof id === 'string' && Boolean(id),
  );
  const unique = [...new Set(ids)];
  if (unique.length === 0) {
    throw fail('INVALID_CONFIG', {
      message: 'fileIds must be a non-empty array.',
    });
  }
  if (unique.length > MCP_BULK_UPDATE_MAX_FILES) {
    throw fail('BULK_TOO_LARGE', {
      message: `bulk_update_files accepts at most ${MCP_BULK_UPDATE_MAX_FILES} file ids.`,
    });
  }
  return unique;
}

function resolveBulkUpdate(args: Record<string, unknown>): {
  operation: BulkOperation;
  params: Record<string, unknown>;
} {
  if (args.tags !== undefined) {
    return {
      operation: 'tags',
      params: { add: tagsArg({ tags: args.tags }) },
    };
  }
  if (args.attrs !== undefined) {
    return {
      operation: 'attrs',
      params: { set: attrsArg({ attrs: args.attrs }) ?? {}, unset: [] },
    };
  }
  if (args.visibility !== undefined) {
    const visibility = stringArg(args, 'visibility');
    if (visibility !== 'public' && visibility !== 'private') {
      throw fail('INVALID_CONFIG', {
        message: 'visibility must be public or private.',
      });
    }
    return {
      operation: 'visibility',
      params: { visibility: visibility as Visibility },
    };
  }
  if (args.favorite !== undefined) {
    if (args.favorite !== true && args.favorite !== false) {
      throw fail('INVALID_CONFIG', { message: 'favorite must be a boolean.' });
    }
    return {
      operation: 'favorite',
      params: { favorite: args.favorite },
    };
  }
  if (args.libraryHidden !== undefined) {
    if (args.libraryHidden !== true && args.libraryHidden !== false) {
      throw fail('INVALID_CONFIG', {
        message: 'libraryHidden must be a boolean.',
      });
    }
    return {
      operation: 'libraryHidden',
      params: { hidden: args.libraryHidden },
    };
  }
  throw fail('INVALID_CONFIG', {
    message:
      'Set exactly one of tags, attrs, visibility, favorite, or libraryHidden.',
  });
}

function isBulkResult(value: unknown): value is BulkResult {
  return !!value && typeof value === 'object' && 'items' in value;
}

export const bulkHandlers: Record<string, McpDataToolHandler> = {
  bulk_update_files: async (args, ctx) => {
    const fileIds = fileIdsArg(args);
    const { operation, params } = resolveBulkUpdate(args);
    await ctx.authorizeExtra(bulkGateOperation(operation));
    const input: BulkInput = {
      operation,
      fileIds,
      mode: 'sync',
      params,
    };
    const out = await ctx.files.bulk(input, ctx.request);
    if (!isBulkResult(out)) {
      throw fail('INVALID_CONFIG', {
        message: 'MCP bulk_update_files requires synchronous bulk execution.',
      });
    }
    return result({
      bulkId: out.bulkId,
      operation: out.operation,
      state: out.state,
      total: out.total,
      succeeded: out.succeeded,
      failed: out.failed,
      skipped: out.skipped,
      items: out.items,
    });
  },
};
