import { fail } from '../../errors/error.js';
import type { ArchiveCreateInput } from '../../types/index.js';
import { deliverySummaryText } from '../project.js';
import type {
  McpDataContext,
  McpDataToolHandler,
  McpToolResult,
} from '../types.js';
import { numberArg, stringArg } from './shared.js';

/**
 * `data` delivery tools (scope `delivery`, ADR 0038 D9). They mint bearer
 * links, so they are listed only when the server grants `delivery`, every
 * TTL is lowered to `mcp.maxUrlTtlSeconds`, and the link base is the
 * server-configured files handler (`runtime.deliveryBaseUrl`, else
 * `publicBaseUrl`), never a model-chosen host and never the service's
 * `http://localhost` fallback. The link is returned to the caller only: the
 * service records no URL in telemetry, events, or logs, and nothing here
 * logs it.
 */

/** `mcp.maxUrlTtlSeconds` when the server config is not known (schema default). */
const DEFAULT_MAX_URL_TTL_SECONDS = 900;

const NO_BASE_URL =
  'Delivery links need an absolute base URL for the files handler: set FILEVORA_PUBLIC_BASE_URL (stdio) or deliveryBaseUrl (createFilesMcpHandler).';

/** The server's TTL cap (D16). */
function maxUrlTtl(ctx: McpDataContext): number {
  return (
    ctx.runtime.config?.mcp.maxUrlTtlSeconds ??
    (ctx.files.config as { mcp?: { maxUrlTtlSeconds?: number } } | undefined)
      ?.mcp?.maxUrlTtlSeconds ??
    DEFAULT_MAX_URL_TTL_SECONDS
  );
}

/** The requested TTL lowered to the cap (`capped` when it was lowered). */
function ttlFor(
  args: Record<string, unknown>,
  ctx: McpDataContext,
): { ttl: number; capped: boolean } {
  const cap = maxUrlTtl(ctx);
  const requested = numberArg(args, 'expiresInSeconds');
  return {
    ttl: Math.min(requested ?? cap, cap),
    capped: requested !== undefined && requested > cap,
  };
}

/**
 * The absolute http(s) base URL of the host's files handler. Never echoes
 * the configured value in an error (it may be a misconfigured secret URL).
 */
function deliveryBase(ctx: McpDataContext): string {
  const configured = ctx.runtime.deliveryBaseUrl
    ? ctx.runtime.deliveryBaseUrl()
    : (ctx.runtime.config?.publicBaseUrl ?? ctx.files.config?.publicBaseUrl);
  if (typeof configured !== 'string' || configured.length === 0)
    throw fail('INVALID_CONFIG', { message: NO_BASE_URL });
  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    throw fail('INVALID_CONFIG', { message: NO_BASE_URL });
  }
  // The link is `<base><path>`: credentials would be handed to every link
  // holder, and a query or fragment would swallow the token path.
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    configured.includes('?') ||
    configured.includes('#')
  )
    throw fail('INVALID_CONFIG', { message: NO_BASE_URL });
  // The parser's normalized form (no surrounding whitespace, no tab or
  // newline), without trailing slashes.
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

/** `original` (absent, `original`, `_original`) or a version name. */
function versionArg(args: Record<string, unknown>): string | undefined {
  const value = stringArg(args, 'version');
  return value === undefined || value === 'original' || value === '_original'
    ? undefined
    : value;
}

export const deliveryHandlers: Record<string, McpDataToolHandler> = {
  get_delivery_url: async (args, ctx): Promise<McpToolResult> => {
    const fileId = stringArg(args, 'fileId')!;
    const { ttl, capped } = ttlFor(args, ctx);
    const baseUrl = deliveryBase(ctx);
    const version = versionArg(args);
    // `signUrl` does not check the version: refuse here what the files
    // handler would refuse at fetch time, so the model never receives a
    // dead link. Same codes as the delivery route (NOT_FOUND for a file
    // that is not stored yet) and the content route (DELIVERY_NOT_FOUND).
    const record = await ctx.files.get(fileId, ctx.request);
    if (record.uploadState !== 'verified' || !record.checksum)
      throw fail('NOT_FOUND');
    if (version !== undefined) {
      const variant = (record.variants ?? []).find(
        (item) => item.name === version,
      );
      // The HLS package has its own token route: get_hls_url.
      if (!variant || variant.status !== 'ready' || variant.hls)
        throw fail('DELIVERY_NOT_FOUND');
    }
    const signed = await ctx.files.signUrl(
      fileId,
      {
        ...(version !== undefined ? { version } : {}),
        expiresIn: ttl,
        baseUrl,
        ...(args.download === true ? { disposition: 'attachment' } : {}),
      },
      ctx.request,
    );
    return {
      content: [
        {
          type: 'text',
          text: deliverySummaryText(signed.url, signed.expiresAt),
        },
      ],
      structuredContent: {
        fileId: record.id,
        version: version ?? 'original',
        url: signed.url,
        expiresAt: signed.expiresAt,
        ttlSeconds: ttl,
        capped,
      },
    };
  },
  create_archive_url: async (args, ctx): Promise<McpToolResult> => {
    const fileIds = args.fileIds;
    if (!Array.isArray(fileIds)) {
      throw fail('INVALID_CONFIG', {
        message: 'fileIds must be a non-empty array.',
      });
    }
    const ids = [
      ...new Set(
        fileIds.filter(
          (id): id is string => typeof id === 'string' && Boolean(id),
        ),
      ),
    ];
    if (ids.length === 0) {
      throw fail('INVALID_CONFIG', {
        message: 'fileIds must be a non-empty array.',
      });
    }
    const maxFiles = ctx.files.config.archive.maxFiles;
    if (ids.length > maxFiles) {
      throw fail('ARCHIVE_TOO_LARGE', {
        message: `create_archive_url accepts at most ${maxFiles} file ids.`,
      });
    }
    const { ttl, capped } = ttlFor(args, ctx);
    const baseUrl = deliveryBase(ctx);
    const body: ArchiveCreateInput = {
      fileIds: ids,
      expiresInSeconds: ttl,
      ...(stringArg(args, 'filename')
        ? { filename: stringArg(args, 'filename') }
        : {}),
      ...(args.includeManifest === true ? { includeManifest: true } : {}),
    };
    const grant = await ctx.files.createArchive(
      { ...body, baseUrl },
      ctx.request,
    );
    return {
      content: [
        { type: 'text', text: deliverySummaryText(grant.url, grant.expiresAt) },
      ],
      structuredContent: {
        archiveId: grant.archiveId,
        url: grant.url,
        expiresAt: grant.expiresAt,
        filename: grant.filename,
        fileCount: grant.fileCount,
        totalBytes: grant.totalBytes,
        ttlSeconds: ttl,
        capped,
        skipped: grant.skipped,
        mode: grant.mode,
      },
    };
  },
  get_hls_url: async (args, ctx): Promise<McpToolResult> => {
    const { ttl, capped } = ttlFor(args, ctx);
    const baseUrl = deliveryBase(ctx);
    const signed = await ctx.files.getHlsUrl(
      stringArg(args, 'fileId')!,
      { expiresIn: ttl, baseUrl },
      ctx.request,
    );
    // A public package is served without expiry.
    const expiresAt = signed.expiresAt ?? null;
    return {
      content: [
        { type: 'text', text: deliverySummaryText(signed.url, expiresAt) },
      ],
      structuredContent: {
        fileId: signed.fileId,
        url: signed.url,
        expiresAt,
        ttlSeconds: expiresAt === null ? null : ttl,
        // No TTL applies to a public package, so nothing was lowered.
        capped: expiresAt === null ? false : capped,
      },
    };
  },
};
