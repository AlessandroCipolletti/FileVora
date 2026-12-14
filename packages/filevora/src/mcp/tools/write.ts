import { fail, isFileSdkError } from '../../errors/error.js';
import type { Visibility } from '../../types/index.js';
import {
  type McpWriteKind,
  projectFileDetail,
  projectJob,
  writeSummaryText,
} from '../project.js';
import type {
  McpDataContext,
  McpDataToolHandler,
  McpToolResult,
} from '../types.js';
import { stringArg, withErrorDetails } from './shared.js';

/**
 * `data` write tools (scope `write`, ADR 0038). Same identity rules as the
 * read tools: the tenant, principal, and owner come from `ctx.request`
 * (server configuration or host authentication), never from arguments.
 * Each tool calls the service method the matching HTTP route calls, so
 * validation, error codes, and events are the HTTP ones. Results are
 * allowlisted projections (`{ file: McpFileDetail }` or `{ job }`) with a
 * fixed summary text (D10). Nothing here deletes or purges: `trash_file` is
 * the only removal and it is restorable.
 */

/** `mcp.maxTextBytes` when the server config is not known (schema default). */
const DEFAULT_MAX_TEXT_BYTES = 65_536;

/** A successful write result: fixed sentence plus the structured projection. */
function result(
  kind: McpWriteKind,
  structuredContent: Record<string, unknown>,
): McpToolResult {
  return {
    content: [{ type: 'text', text: writeSummaryText(kind) }],
    structuredContent,
  };
}

/** `mcp.maxTextBytes` of the server configuration (D16). */
function maxTextBytes(ctx: McpDataContext): number {
  return (
    ctx.runtime.config?.mcp.maxTextBytes ??
    (ctx.files.config as { mcp?: { maxTextBytes?: number } } | undefined)?.mcp
      ?.maxTextBytes ??
    DEFAULT_MAX_TEXT_BYTES
  );
}

/**
 * The `attrs` argument as the HTTP adapter reads it (`attrsField`): own
 * string entries only (schema-validated before the handler runs).
 */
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

/** The `tags` argument as the HTTP adapter reads it (`tagList`). */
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

/**
 * Characters removed from a model-chosen file name: controls (C0, DEL, C1),
 * bidirectional marks, embeddings, overrides and isolates (which can make
 * `invoice\u202Etxt.exe` read as `invoiceexe.txt`), line/paragraph
 * separators, zero-width space, word joiner, and BOM. ZWJ/ZWNJ stay (emoji
 * sequences, Persian and Indic text).
 */
const NAME_INVISIBLE =
  /[\p{Cc}\u061C\u200B\u200E\u200F\u2028-\u202E\u2060\u2066-\u2069\uFEFF]/gu;

/**
 * The `name` argument of `create_text_file`. The name is a display name only
 * (object keys never derive from it, and the media type is always
 * `text/plain`); the service then applies `sanitizeFilename` as for
 * `POST /files/text`. Stricter than HTTP because the caller is a model that
 * may relay untrusted text: invisible characters are removed, only the last
 * path component is kept, and a name that leaves nothing, `.`, or `..` is
 * refused instead of silently becoming `file`. Never echoes the name.
 */
function textFileNameArg(args: Record<string, unknown>): string | undefined {
  const raw = stringArg(args, 'name');
  if (raw === undefined) return undefined;
  const base = (
    raw.replace(NAME_INVISIBLE, '').split(/[/\\]/).pop() ?? ''
  ).trim();
  if (base === '' || base === '.' || base === '..') {
    throw fail('INVALID_CONFIG', {
      message:
        'name must be a file name: it is empty, . or .. once path components and invisible characters are removed.',
    });
  }
  return base;
}

function visibilityArg(args: Record<string, unknown>): Visibility | undefined {
  const value = stringArg(args, 'visibility');
  return value === 'public' || value === 'private' ? value : undefined;
}

/** The schema-required `fileId` (validated before the handler runs). */
function fileIdArg(args: Record<string, unknown>): string {
  return stringArg(args, 'fileId')!;
}

export const writeHandlers: Record<string, McpDataToolHandler> = {
  create_text_file: async (args, ctx) => {
    const text = stringArg(args, 'text')!;
    const limit = maxTextBytes(ctx);
    // The MCP cap is in UTF-8 bytes; the service keeps its own 200,000
    // character limit (INVALID_CONFIG, as POST /files/text).
    if (Buffer.byteLength(text, 'utf8') > limit) {
      throw fail('FILE_TOO_LARGE', {
        message: `The text is larger than the MCP text limit of ${limit} UTF-8 bytes (FILEVORA_MCP_MAX_TEXT_BYTES).`,
      });
    }
    const name = textFileNameArg(args);
    const visibility = visibilityArg(args);
    const attrs = attrsArg(args);
    const record = await ctx.files.createTextFile(
      {
        text,
        ...(name ? { name } : {}),
        ...(visibility ? { visibility } : {}),
        ...(attrs ? { attrs } : {}),
      },
      ctx.request,
    );
    return result('create_text_file', { file: projectFileDetail(record) });
  },
  set_tags: async (args, { files, request }) => {
    const fileId = fileIdArg(args);
    const tags = tagsArg(args);
    const mode = stringArg(args, 'mode') ?? 'add';
    // Same mapping as POST (add), DELETE (remove), PUT (replace) /files/:fileId/tags.
    const record =
      mode === 'replace'
        ? await files.replaceTags(fileId, tags, request)
        : mode === 'remove'
          ? await files.removeTags(fileId, tags, request)
          : await files.addTags(fileId, tags, request);
    return result('set_tags', { file: projectFileDetail(record) });
  },
  set_attrs: async (args, { files, request }) => {
    const record = await files.patchAttrs(
      fileIdArg(args),
      attrsArg(args) ?? {},
      request,
      stringArg(args, 'mode') === 'replace' ? 'replace' : 'merge',
    );
    return result('set_attrs', { file: projectFileDetail(record) });
  },
  set_visibility: async (args, { files, request }) => {
    // The service enforces defaults.allowPublicFiles (FORBIDDEN otherwise).
    const record = await files.setVisibility(
      fileIdArg(args),
      stringArg(args, 'visibility') as Visibility,
      request,
    );
    return result('set_visibility', { file: projectFileDetail(record) });
  },
  trash_file: async (args, { files, request }) =>
    result('trash_file', {
      file: projectFileDetail(await files.trash(fileIdArg(args), request)),
    }),
  restore_file: async (args, { files, request }) =>
    result('restore_file', {
      file: projectFileDetail(await files.restore(fileIdArg(args), request)),
    }),
  retry_job: async (args, { files, request }) =>
    result('retry_job', {
      job: projectJob(await files.retryJob(stringArg(args, 'jobId')!, request)),
    }),
  describe_file: async (args, { files, request }) => {
    try {
      const record = await files.describeFile(fileIdArg(args), request);
      return result('describe_file', {
        file: projectFileDetail(record),
        descriptionsReady: true,
      });
    } catch (error) {
      if (isFileSdkError(error) && error.code === 'DESCRIPTION_NOT_CONFIGURED')
        throw withErrorDetails(error, { descriptionsReady: false });
      throw error;
    }
  },
};
