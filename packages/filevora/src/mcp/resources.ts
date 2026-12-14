import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isFileSdkError } from '../errors/error.js';
import { readManifest } from '../manifest/index.js';
import { packageRoot } from '../package-root.js';
import { redactSecrets, scrubDeep, scrubSecretValues } from '../redact.js';
import {
  MCP_FILE_RESOURCE_TEMPLATE,
  MCP_FILE_TEXT_RESOURCE_TEMPLATE,
  MCP_LLMS_TXT_RESOURCE_URI,
  MCP_MANIFEST_RESOURCE_URI,
  type McpResourceSpec,
  resourceSpecs,
} from './catalog.js';
import { takeOrThrow, tracedMcpCall } from './guard.js';
import { projectFileDetail } from './project.js';
import { authorizeOrThrow, runtimeFiles, runtimeSecrets } from './registry.js';
import { errorDetailsOf } from './tools/shared.js';
import type { McpCallContext, McpRuntime } from './types.js';

/**
 * MCP resources (ADR 0038, D11), SDK-free: the SDK adapter (`server.ts`) and
 * the test shim (`stdio.ts` `handleMcpMessage`) call the same functions.
 *
 * - `filevora://files/{fileId}`: one file's `McpFileDetail` JSON (the
 *   `get_file` projection). `resources/list` pages through the tenant's files;
 *   list entries carry only the file id (no user-generated string).
 * - `filevora://files/{fileId}/text`: a text file's body, capped at
 *   `mcp.maxTextBytes` UTF-8 bytes.
 * - `filevora://manifest`, `filevora://docs/llms.txt`: static, no identity.
 *
 * The tenant always comes from the server's identity, never from the URI.
 * File resources need an identity and scope `read` (otherwise they are not
 * registered), then `authorize` (`file.list` / `file.read`). An unknown,
 * malformed, trashed, other-tenant, or (for `/text`) non-text file id is the
 * same resource-not-found error, so a URI never reveals that a file exists.
 * Every result is scrubbed of the server's secret values.
 */

/** Page size when the server config is not known (schema default of `mcp.maxResults`). */
const DEFAULT_MAX_RESULTS = 50;
/** Text cap when the server config is not known (schema default of `mcp.maxTextBytes`). */
const DEFAULT_MAX_TEXT_BYTES = 65_536;
/** Longest file id a resource URI may carry (same bound as the `fileId` tool argument). */
const MAX_FILE_ID = 128;
/** Longest `resources/list` cursor (same bound as the list tools' `cursor` argument). */
const MAX_CURSOR = 1024;

/* eslint-disable-next-line no-control-regex -- matches control characters on purpose */
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const FILE_URI = /^filevora:\/\/files\/([^/?#]+)$/;
const FILE_TEXT_URI = /^filevora:\/\/files\/([^/?#]+)\/text$/;

export interface McpResourceEntry {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType: string;
}

// Type aliases (not interfaces), so they are assignable to the SDK's indexed result types.
export type McpResourceListResult = {
  resources: McpResourceEntry[];
  nextCursor?: string;
};

export type McpResourceContents = {
  uri: string;
  mimeType: string;
  text: string;
  _meta?: Record<string, unknown>;
};

export type McpResourceReadResult = { contents: McpResourceContents[] };

/**
 * A resource the caller cannot read: unknown URI, malformed or unknown file
 * id, another tenant's file, a file without a text body, or no identity.
 * Mapped to the protocol's resource-not-found error (`-32602`, data `{ uri }`).
 */
export class McpResourceNotFoundError extends Error {
  readonly uri: string;
  constructor(uri: string) {
    const echoed = echoUri(uri);
    super(`Resource not found: ${echoed}`);
    this.name = 'McpResourceNotFoundError';
    this.uri = echoed;
  }
}

/** Longest requested URI echoed back in a not-found error (code points). */
const MAX_ECHOED_URI = 256;
/** Control, format (zero-width, bidi), and line/paragraph separator characters. */
const UNSAFE_URI_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * The requested URI as a not-found error repeats it: a model-supplied string,
 * so control and invisible formatting characters are removed and it is cut to
 * 256 code points (`…` marks a cut). A well-formed resource URI is unchanged.
 */
function echoUri(uri: string): string {
  const clean = [...uri.replace(UNSAFE_URI_CHARS, '')];
  return clean.length > MAX_ECHOED_URI
    ? `${clean.slice(0, MAX_ECHOED_URI).join('')}…`
    : clean.join('');
}

/** A JSON-RPC error for a failed resource request (resources have no `isError` result). */
export interface McpResourceErrorPayload {
  code: number;
  message: string;
  data?: Record<string, unknown>;
  /** `true` for resource-not-found (`data` is exactly `{ uri }`). */
  notFound?: true;
}

/** JSON-RPC codes used by resource errors. */
const INVALID_REQUEST = -32600;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

/** Path of the shipped `llms.txt`, or `null` when this install has none. */
function llmsTxtPath(): string | null {
  try {
    const file = path.join(packageRoot(), 'llms.txt');
    return existsSync(file) ? file : null;
  } catch {
    return null;
  }
}

/**
 * The resources this runtime registers: static resources always (the
 * `llms.txt` one only when the package ships the file), file templates with an
 * identity and scope `read`.
 */
export function selectResources(runtime: McpRuntime): McpResourceSpec[] {
  return resourceSpecs({
    identity: runtime.identity !== null,
    scopes: runtime.scopes,
  }).filter(
    (spec) => spec.uri !== MCP_LLMS_TXT_RESOURCE_URI || llmsTxtPath() !== null,
  );
}

/** `filevora://files/<id>` with the id percent-encoded. */
function fileResourceUri(fileId: string): string {
  return `filevora://files/${encodeURIComponent(fileId)}`;
}

function scrub<T>(value: T, runtime: McpRuntime): T {
  const secrets = runtimeSecrets(runtime);
  return secrets.length === 0 ? value : (scrubDeep(value, secrets, false) as T);
}

/** `mcp.maxResults` / `mcp.maxTextBytes` of the server config (D16). */
function mcpLimit(
  runtime: McpRuntime,
  key: 'maxResults' | 'maxTextBytes',
  fallback: number,
): number {
  const fromFiles = (
    runtime.files?.config as
      { mcp?: { maxResults?: number; maxTextBytes?: number } } | undefined
  )?.mcp?.[key];
  const override =
    key === 'maxResults' ? runtime.limits?.maxResults : undefined;
  return override ?? runtime.config?.mcp[key] ?? fromFiles ?? fallback;
}

/** The identity of a file resource call; without one the resource does not exist for the caller. */
function identityFor(ctx: McpCallContext, uri: string) {
  const identity = ctx.runtime.identity;
  if (!identity) throw new McpResourceNotFoundError(uri);
  return identity;
}

function requestFor(identity: NonNullable<McpRuntime['identity']>): {
  principal: NonNullable<McpRuntime['identity']>['principal'];
  ownerId?: string;
} {
  return {
    principal: identity.principal,
    ...(identity.ownerId !== undefined ? { ownerId: identity.ownerId } : {}),
  };
}

/**
 * The file id of a resource URI variable: percent-decoded, 1..128 code
 * points, no control characters. Anything else is resource-not-found (the
 * same error as an unknown id).
 */
function resourceFileId(
  raw: string | string[] | undefined,
  uri: string,
): string {
  const value = Array.isArray(raw) ? (raw.length === 1 ? raw[0] : '') : raw;
  let id: string;
  try {
    id = decodeURIComponent(value ?? '');
  } catch {
    throw new McpResourceNotFoundError(uri);
  }
  const length = [...id].length;
  if (length === 0 || length > MAX_FILE_ID || CONTROL.test(id)) {
    throw new McpResourceNotFoundError(uri);
  }
  return id;
}

/** Reads one live file of the caller's tenant, or throws resource-not-found. */
async function readOwnFile(
  fileId: string,
  uri: string,
  ctx: McpCallContext,
  resourceName: string,
  template: string,
) {
  const identity = identityFor(ctx, uri);
  await authorizeOrThrow(
    ctx.runtime,
    identity,
    'file.read',
    resourceName,
    ctx.signal,
    template,
  );
  const files = runtimeFiles(ctx.runtime);
  try {
    return await files.get(fileId, requestFor(identity), { detailed: true });
  } catch (error) {
    if (isFileSdkError(error) && error.code === 'FILE_NOT_FOUND') {
      throw new McpResourceNotFoundError(uri);
    }
    throw error;
  }
}

/** `filevora://files/{fileId}`: the file's `McpFileDetail` as JSON. */
async function readFileResource(
  fileId: string,
  uri: string,
  ctx: McpCallContext,
): Promise<McpResourceReadResult> {
  const record = await readOwnFile(
    fileId,
    uri,
    ctx,
    'file',
    MCP_FILE_RESOURCE_TEMPLATE,
  );
  return scrub(
    {
      contents: [
        {
          uri: fileResourceUri(record.id),
          mimeType: 'application/json',
          text: JSON.stringify(projectFileDetail(record)),
        },
      ],
    },
    ctx.runtime,
  );
}

/**
 * `text` cut to at most `maxBytes` UTF-8 bytes on a code-point boundary
 * (never half a multi-byte sequence).
 */
export function capUtf8(
  text: string,
  maxBytes: number,
): { text: string; totalBytes: number; truncated: boolean } {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) {
    return { text, totalBytes: bytes.length, truncated: false };
  }
  let end = Math.max(0, maxBytes);
  // Step back over continuation bytes (10xxxxxx) to the start of a sequence.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return {
    text: bytes.subarray(0, end).toString('utf8'),
    totalBytes: bytes.length,
    truncated: true,
  };
}

/** `filevora://files/{fileId}/text`: the body of a text file, capped at `mcp.maxTextBytes`. */
async function readTextResource(
  fileId: string,
  uri: string,
  ctx: McpCallContext,
): Promise<McpResourceReadResult> {
  const record = await readOwnFile(
    fileId,
    uri,
    ctx,
    'file_text',
    MCP_FILE_TEXT_RESOURCE_TEMPLATE,
  );
  if (typeof record.textContent !== 'string') {
    throw new McpResourceNotFoundError(uri);
  }
  // Scrub before the cap, so the replacement can never push the text over it.
  const body = scrubSecretValues(
    record.textContent,
    runtimeSecrets(ctx.runtime),
  );
  const capped = capUtf8(
    body,
    mcpLimit(ctx.runtime, 'maxTextBytes', DEFAULT_MAX_TEXT_BYTES),
  );
  return {
    contents: [
      {
        uri: `${fileResourceUri(record.id)}/text`,
        mimeType: 'text/plain',
        text: capped.text,
        ...(capped.truncated
          ? {
              _meta: {
                'filevora/truncated': true,
                'filevora/totalBytes': capped.totalBytes,
              },
            }
          : {}),
      },
    ],
  };
}

/** A static resource (`filevora://manifest`, `filevora://docs/llms.txt`). */
function readStaticResource(
  uri: string,
  ctx: McpCallContext,
): McpResourceReadResult {
  if (uri === MCP_MANIFEST_RESOURCE_URI) {
    return scrub(
      {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(readManifest()),
          },
        ],
      },
      ctx.runtime,
    );
  }
  const llms = uri === MCP_LLMS_TXT_RESOURCE_URI ? llmsTxtPath() : null;
  if (llms === null) throw new McpResourceNotFoundError(uri);
  return scrub(
    {
      contents: [
        { uri, mimeType: 'text/markdown', text: readFileSync(llms, 'utf8') },
      ],
    },
    ctx.runtime,
  );
}

/**
 * `resources/list`: the static resources (first page only), then one page of
 * the tenant's files (`files.list`, page size `mcp.maxResults`) when the file
 * template is registered. `nextCursor` is the `files.list` cursor. A cursor on
 * a server without file resources, an empty cursor, or one longer than 1024
 * characters (the `cursor` bound of the list tools) is invalid.
 */
export function listResources(
  ctx: McpCallContext,
  cursor: string | undefined,
): Promise<McpResourceListResult> {
  return guardedResourceCall(ctx, 'resource.list', () =>
    listResourcesPage(ctx, cursor),
  );
}

async function listResourcesPage(
  ctx: McpCallContext,
  cursor: string | undefined,
): Promise<McpResourceListResult> {
  const specs = selectResources(ctx.runtime);
  const fileSpec = specs.find(
    (spec) => spec.uri === MCP_FILE_RESOURCE_TEMPLATE,
  );
  if (
    cursor !== undefined &&
    (!fileSpec || cursor.length === 0 || cursor.length > MAX_CURSOR)
  ) {
    throw new McpInvalidCursorError();
  }
  const resources: McpResourceEntry[] =
    cursor === undefined
      ? specs
          .filter((spec) => spec.kind === 'static')
          .map((spec) => ({
            uri: spec.uri,
            name: spec.name,
            title: spec.title,
            description: spec.description,
            mimeType: spec.mimeType,
          }))
      : [];
  if (!fileSpec) return scrub({ resources }, ctx.runtime);
  const identity = identityFor(ctx, MCP_FILE_RESOURCE_TEMPLATE);
  await authorizeOrThrow(
    ctx.runtime,
    identity,
    fileSpec.listOperation!,
    fileSpec.name,
    ctx.signal,
    fileSpec.uri,
  );
  const files = runtimeFiles(ctx.runtime);
  const page = await files.list(
    {
      limit: mcpLimit(ctx.runtime, 'maxResults', DEFAULT_MAX_RESULTS),
      ...(cursor !== undefined ? { cursor } : {}),
    },
    requestFor(identity),
  );
  // Only the id: no file name, tag, or other user-generated string in a list.
  for (const item of page.items) {
    resources.push({
      uri: fileResourceUri(item.id),
      name: item.id,
      mimeType: 'application/json',
    });
  }
  return scrub(
    {
      resources,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    },
    ctx.runtime,
  );
}

/** `resources/templates/list` entries of this runtime. */
export function listResourceTemplates(runtime: McpRuntime): Array<{
  uriTemplate: string;
  name: string;
  title: string;
  description: string;
  mimeType: string;
}> {
  return selectResources(runtime)
    .filter((spec) => spec.kind === 'template')
    .map((spec) => ({
      uriTemplate: spec.uri,
      name: spec.name,
      title: spec.title,
      description: spec.description,
      mimeType: spec.mimeType,
    }));
}

/**
 * `resources/read` by URI: the SDK adapter's `resources/read` handler and the
 * test shim both call this (the SDK's own template matcher is not used, so an
 * unmatched URI gets the same sanitized not-found error as an unknown id).
 */
export function readResource(
  uri: string,
  ctx: McpCallContext,
): Promise<McpResourceReadResult> {
  const label = FILE_URI.test(uri)
    ? 'resource.file'
    : FILE_TEXT_URI.test(uri)
      ? 'resource.text'
      : 'resource.static';
  return guardedResourceCall(ctx, label, () => readResourceByUri(uri, ctx));
}

/**
 * One resource request inside the `filevora.mcp.tool` span, counted against
 * the per-minute budget first (D16: resource reads count like tool calls;
 * before `authorize`). Over the budget → `RATE_LIMITED` (a JSON-RPC error,
 * see `resourceErrorPayload`).
 */
function guardedResourceCall<T>(
  ctx: McpCallContext,
  label:
    'resource.list' | 'resource.file' | 'resource.text' | 'resource.static',
  fn: () => Promise<T>,
): Promise<T> {
  const scope = label === 'resource.static' ? 'none' : 'read';
  return tracedMcpCall(ctx.runtime, label, scope, async () => {
    await takeOrThrow(ctx.runtime);
    return fn();
  });
}

async function readResourceByUri(
  uri: string,
  ctx: McpCallContext,
): Promise<McpResourceReadResult> {
  const specs = selectResources(ctx.runtime);
  const served = (template: string) =>
    specs.some((spec) => spec.uri === template);
  const fileMatch = FILE_URI.exec(uri);
  if (fileMatch && served(MCP_FILE_RESOURCE_TEMPLATE)) {
    return readFileResource(resourceFileId(fileMatch[1], uri), uri, ctx);
  }
  const textMatch = FILE_TEXT_URI.exec(uri);
  if (textMatch && served(MCP_FILE_TEXT_RESOURCE_TEMPLATE)) {
    return readTextResource(resourceFileId(textMatch[1], uri), uri, ctx);
  }
  if (specs.some((spec) => spec.kind === 'static' && spec.uri === uri)) {
    return readStaticResource(uri, ctx);
  }
  throw new McpResourceNotFoundError(uri);
}

/** A `resources/list` cursor this server did not issue (or cannot use). */
export class McpInvalidCursorError extends Error {
  constructor() {
    super('Invalid cursor.');
    this.name = 'McpInvalidCursorError';
  }
}

/**
 * The JSON-RPC error of a failed resource request. Resource-not-found is
 * `-32602` with data `{ uri }`; an `authorize` deny is `-32600` `FORBIDDEN`
 * (fail closed, nothing echoed); a bad cursor or list query is `-32602`;
 * anything else is `-32603` with the Filevora code. Messages are redacted and
 * scrubbed of the server's secret values.
 */
export function resourceErrorPayload(
  error: unknown,
  runtime: McpRuntime,
): McpResourceErrorPayload {
  if (error instanceof McpResourceNotFoundError) {
    return {
      code: INVALID_PARAMS,
      message: error.message,
      data: { uri: error.uri },
      notFound: true,
    };
  }
  if (error instanceof McpInvalidCursorError) {
    return { code: INVALID_PARAMS, message: error.message };
  }
  const clean = (message: string) =>
    scrubSecretValues(redactSecrets(message), runtimeSecrets(runtime));
  if (isFileSdkError(error)) {
    const details = errorDetailsOf(error);
    const code =
      error.code === 'FORBIDDEN'
        ? INVALID_REQUEST
        : error.code === 'LIST_QUERY_INVALID'
          ? INVALID_PARAMS
          : INTERNAL_ERROR;
    return {
      code,
      message: clean(`${error.code}: ${error.message}`),
      // RATE_LIMITED adds { limit, retryAfterSeconds }.
      data: { code: error.code, retryable: error.retryable, ...details },
    };
  }
  return {
    code: INTERNAL_ERROR,
    message:
      error instanceof Error ? clean(error.message) : 'Resource read failed.',
  };
}
