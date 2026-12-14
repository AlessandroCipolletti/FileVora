import { fail, isFileSdkError } from '../../errors/error.js';
import type { ProgressEvent } from '../../progress/event.js';
import type { FileRecord, Visibility } from '../../types/index.js';
import {
  longSummaryText,
  type McpLongState,
  type McpWriteKind,
  projectFileDetail,
  projectFileSummary,
  projectJob,
  writeSummaryText,
} from '../project.js';
import type {
  McpDataContext,
  McpDataToolHandler,
  McpToolResult,
} from '../types.js';
import { numberArg, stringArg, withErrorDetails } from './shared.js';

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

/** Default and largest `waitSeconds` of the long tools. */
const DEFAULT_WAIT_SECONDS = 60;
const MAX_WAIT_SECONDS = 120;
/** Delay between progress snapshots while waiting. */
const WAIT_POLL_MS = 250;
/** `total` of the progress notifications of the long tools. */
const PROGRESS_TOTAL = 3;

/** A catalog-shaped error code from a progress snapshot (never free text). */
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

function errorCodeOf(value: unknown): string | null {
  return typeof value === 'string' && ERROR_CODE.test(value) ? value : null;
}

/** The state of a terminal progress snapshot, as the long tools report it. */
function terminalState(snapshot: ProgressEvent): McpLongState {
  if (snapshot.state === 'partially_ready') return 'partially_ready';
  if (
    snapshot.state === 'failed' ||
    snapshot.state === 'quarantined' ||
    snapshot.state === 'deleted'
  )
    return 'failed';
  // `ready`, or `none` (stored; nothing to process).
  return 'ready';
}

/**
 * Progress position of a snapshot on the 0..3 scale of the long tools:
 * 0 checking, 1 queued, 1..2 downloading, 2..3 processing (or uploading),
 * 3 done.
 */
function progressPosition(snapshot: ProgressEvent): number {
  if (snapshot.terminal) return PROGRESS_TOTAL;
  const ratio =
    snapshot.percentage === null
      ? 0
      : Math.min(Math.max(snapshot.percentage, 0), 100) / 100;
  const start = snapshot.phase === 'download' ? 1 : 2;
  // Never reach the next step before the phase is really over.
  return start + Math.min(ratio, 0.99);
}

/** Sends a progress notification when the client asked for one and it increases. */
function progressSender(
  ctx: McpDataContext,
): (progress: number, message: string) => Promise<void> {
  let last = -Infinity;
  return async (progress, message) => {
    if (!ctx.progress || !(progress > last)) return;
    last = progress;
    await ctx.progress({ progress, total: PROGRESS_TOTAL, message });
  };
}

interface WaitOutcome {
  state: McpLongState;
  progress: number | null;
  errorCode: string | null;
  jobId: string | null;
}

/**
 * Follows `files.watchProgress` until the file is terminal, `waitSeconds`
 * pass (`timeout`, not an error: the work goes on), or the client cancels
 * (`CANCELLED`; the SDK sends no response to a cancelled request). Never
 * passes a `baseUrl`, so snapshots carry no version URLs; only the state,
 * the ratio, a catalog error code, and the job id are kept.
 */
async function waitForFile(
  fileId: string,
  args: Record<string, unknown>,
  ctx: McpDataContext,
  send: (progress: number, message: string) => Promise<void>,
): Promise<WaitOutcome> {
  const seconds = Math.min(
    numberArg(args, 'waitSeconds') ?? DEFAULT_WAIT_SECONDS,
    MAX_WAIT_SECONDS,
  );
  const signal = AbortSignal.any([
    ctx.signal,
    AbortSignal.timeout(seconds * 1000),
  ]);
  let progress: number | null = null;
  let jobId: string | null = null;
  for await (const snapshot of ctx.files.watchProgress(fileId, ctx.request, {
    signal,
    intervalMs: WAIT_POLL_MS,
  })) {
    if (ctx.signal.aborted) break;
    if (typeof snapshot.jobId === 'string') jobId = snapshot.jobId;
    if (snapshot.percentage !== null)
      progress = Math.min(Math.max(snapshot.percentage, 0), 100) / 100;
    if (snapshot.terminal) {
      const state = terminalState(snapshot);
      await send(PROGRESS_TOTAL, state === 'failed' ? 'failed' : 'done');
      return {
        state,
        progress: state === 'failed' ? progress : 1,
        errorCode: errorCodeOf(snapshot.errorCode),
        jobId,
      };
    }
    await send(
      progressPosition(snapshot),
      snapshot.phase === 'download' ? 'downloading' : 'processing',
    );
  }
  if (ctx.signal.aborted) throw fail('CANCELLED');
  return { state: 'timeout', progress, errorCode: null, jobId };
}

/** The job id the service recorded on a file (server-generated), if any. */
function recordJobId(record: FileRecord): string | null {
  const value = (record.metadata as Record<string, unknown> | undefined)
    ?.filevoraJobId;
  return typeof value === 'string' && value.length <= 256 ? value : null;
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
  import_from_url: async (args, ctx) => {
    const send = progressSender(ctx);
    await send(0, 'checking URL');
    const visibility = visibilityArg(args);
    const preset = stringArg(args, 'preset');
    const attrs = attrsArg(args);
    // The service runs the SSRF checks (scheme, credentials, port, host
    // lists, resolved addresses) before anything is stored, and again on
    // every redirect hop with the address pinned: the same call as
    // POST /files/from-url. Never a webhook (D19). Its errors never quote
    // the URL.
    const created = await ctx.files.createFromUrl(
      {
        url: stringArg(args, 'url')!,
        ...(preset ? { preset } : {}),
        ...(visibility ? { visibility } : {}),
        ...(typeof args.describe === 'boolean'
          ? { describe: args.describe }
          : {}),
        ...(attrs ? { attrs } : {}),
      },
      ctx.request,
    );
    await send(1, 'queued');
    let outcome: WaitOutcome = {
      state: 'queued',
      progress: null,
      errorCode: null,
      jobId: recordJobId(created),
    };
    let record = created;
    if (args.wait === true) {
      outcome = await waitForFile(created.id, args, ctx, send);
      outcome.jobId ??= recordJobId(created);
      // The stored name, MIME type, size, and states after the wait.
      record = await ctx.files
        .get(created.id, ctx.request)
        .catch(() => created);
    }
    return {
      content: [
        {
          type: 'text',
          text: longSummaryText('import_from_url', outcome.state),
        },
      ],
      structuredContent: {
        file: projectFileSummary(record),
        jobId: outcome.jobId,
        state: outcome.state,
        progress: outcome.progress,
        errorCode: outcome.errorCode,
      },
    };
  },
  reprocess_file: async (args, ctx) => {
    const send = progressSender(ctx);
    const fileId = fileIdArg(args);
    const preset = stringArg(args, 'preset');
    await send(0, 'queueing');
    // onlyFailed is always true over MCP: ready versions are never replaced.
    const job = await ctx.files.reprocessFile(
      fileId,
      {
        onlyFailed: true,
        ...(preset ? { preset } : {}),
        ...(args.describe === true ? { describe: true } : {}),
      },
      ctx.request,
    );
    await send(1, 'queued');
    let outcome: WaitOutcome;
    if (args.wait === true) {
      outcome = await waitForFile(fileId, args, ctx, send);
    } else {
      // One snapshot: in sync processing mode the job already ran.
      const snapshot = await ctx.files.processingSnapshot(fileId, ctx.request);
      outcome = snapshot.terminal
        ? {
            state: terminalState(snapshot),
            progress: terminalState(snapshot) === 'failed' ? null : 1,
            errorCode: errorCodeOf(snapshot.errorCode),
            jobId: job.id,
          }
        : { state: 'queued', progress: null, errorCode: null, jobId: job.id };
    }
    return {
      content: [
        {
          type: 'text',
          text: longSummaryText('reprocess_file', outcome.state),
        },
      ],
      structuredContent: {
        job: projectJob(job),
        state: outcome.state,
        progress: outcome.progress,
        errorCode: outcome.errorCode,
      },
    };
  },
};
