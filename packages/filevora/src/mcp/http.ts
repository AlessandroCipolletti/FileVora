import {
  MCP_IDENTIFIER_FORBIDDEN,
  MCP_IDENTIFIER_MAX,
  MCP_SCOPES,
} from '../config/schema.js';
import { createRequestId, fail } from '../errors/error.js';
import type { Files } from '../server/index.js';
import type {
  AuthorizeMany,
  FileOperation,
  Principal,
  UploadPolicy,
} from '../types/index.js';
import {
  MCP_TRANSPORTS,
  type McpScope,
  type McpToolAnnotations,
  type McpToolMode,
  type McpTransportKind,
} from './catalog.js';
import { telemetryFor } from '../telemetry/index.js';
import {
  createMemoryLimiter,
  createRedisLimiter,
  type McpLimiter,
  type McpLimits,
  resolveMcpLimits,
} from './limits.js';
import { requireMcpSdk } from './sdk.js';
import { buildMcpServer } from './server.js';
import type { McpAuthorizeInput, McpRuntime } from './types.js';

/**
 * Streamable HTTP MCP endpoint behind host authentication (ADR 0038, D2, D4,
 * D5, D8, D9, D15). The SDK's dual-era `createMcpHandler` serves the protocol
 * (2026-07-28 per-request envelopes and the 2025-era stateless fallback);
 * this module owns everything the SDK deliberately leaves to the host: Host
 * and Origin validation, the body cap, authentication through the host's
 * `authenticate` callback, scopes, and the RFC 9728 metadata document. The
 * identity of every call is the principal `authenticate` returned for that
 * request; nothing in a header, the body, or the query selects a tenant.
 *
 * The SDK is loaded only when a handler is created (`requireMcpSdk`), so
 * importing this module (or `filevora/next`) never resolves it. The public
 * types below use Filevora types only: hosts without the SDK still typecheck.
 */

/** @experimental (ADR 0038) Input of the host `authorize` callback for an MCP call. */
export type McpHttpAuthorizeInput = McpAuthorizeInput & {
  /** The HTTP request that carried the MCP message. */
  request: Request;
};

/** @experimental (ADR 0038) RFC 9728 protected-resource metadata served by the handler. */
export interface McpProtectedResourceOptions {
  /** The resource identifier: the absolute URL of the MCP endpoint, e.g. `https://api.example/mcp`. */
  resource: string;
  /** Issuer URLs of the authorization servers that mint tokens for this resource. */
  authorizationServers: readonly string[];
  scopesSupported?: readonly string[];
  bearerMethodsSupported?: readonly string[];
  resourceDocumentation?: string;
}

/** @experimental (ADR 0038) Options of `createFilesMcpHandler`. */
export interface McpHandlerOptions {
  files: Files;
  /** Required. The principal of the request, or `null` (→ 401). Same callback as `createFilesHandler`. */
  authenticate: (request: Request) => Promise<Principal | null>;
  /**
   * Required. Called for every data tool call and file resource read with the
   * HTTP operation name of the tool (`file.list`, `file.trash`, ...); only a
   * literal `true` allows. `file` is always `null` (MCP authorizes before any
   * file is read). A `createFilesHandler` authorize callback fits unchanged.
   */
  authorize: (input: McpHttpAuthorizeInput) => Promise<boolean>;
  /** Optional batch authorization for bulk/archive (1.8.0), same as HTTP handler. */
  authorizeMany?: AuthorizeMany;
  /** Required. Server-owned limits for the principal, as for `createFilesHandler`. */
  policy: (input: {
    principal: Principal;
    request: Request;
  }) => Promise<UploadPolicy>;
  /** Scopes granted to the principal. Default `['read']`. */
  scopes?:
    | readonly McpScope[]
    | ((input: {
        principal: Principal;
        request: Request;
      }) => readonly McpScope[] | Promise<readonly McpScope[]>);
  /**
   * Exact origins (`scheme://host[:port]`) allowed in the `Origin` header,
   * besides the request's own origin. Default `config.mcp.allowedOrigins`.
   * A request without `Origin` (a non-browser client) passes unless its
   * `Sec-Fetch-Site` says it came from another site; `Origin: null` is
   * refused.
   */
  allowedOrigins?: readonly string[];
  /**
   * Hostnames (no port) allowed in the `Host` header (DNS-rebinding
   * protection). Default: `localhost`, `127.0.0.1`, `[::1]`, plus the
   * hostnames of `publicBaseUrl`, a string `deliveryBaseUrl`, the allowed
   * origins, `protectedResource.resource`, and `resourceMetadataUrl`. Any
   * other `Host` is refused with 403, so a host served on a domain without
   * `FILEVORA_PUBLIC_BASE_URL` must list it here. Given, the list replaces
   * the default (loopback included). Compared case-insensitively, without
   * the port and one trailing dot; IDN entries are compared as punycode.
   * `X-Forwarded-Host` is never read: a proxy that rewrites `Host` to an
   * upstream name needs that name here.
   */
  allowedHosts?: readonly string[];
  /** Absolute URL of the protected-resource metadata; adds `resource_metadata` to the 401 `WWW-Authenticate`. */
  resourceMetadataUrl?: string;
  /**
   * Serve RFC 9728 metadata at `/.well-known/oauth-protected-resource[/<path>]`
   * when this handler receives that path (route the origin-root path to it).
   */
  protectedResource?: McpProtectedResourceOptions;
  /** Base URL of the files handler, for delivery links. Default `config.publicBaseUrl`. */
  deliveryBaseUrl?: string | ((request: Request) => string);
  /** Path prefix stripped before matching the well-known path, e.g. `/mcp`. */
  basePath?: string;
  /**
   * Request body cap in bytes. Default 1,048,576. A compressed body
   * (`Content-Encoding` other than `identity`) is refused with 415. The
   * handler sets no read timeout: rely on the server's (Node `requestTimeout`).
   */
  maxBodyBytes?: number;
  /**
   * Overrides of `mcp.rateLimitPerMinute`, `mcp.maxConcurrentOperations`,
   * `mcp.maxResults`, and `mcp.limitsOnRedisError`. The budgets are per
   * principal (tenant + principal id from `authenticate`) and shared by every
   * handler instance through Redis (`REDIS_URL` of `files`). Over a budget, a
   * tool call answers the tool error `RATE_LIMITED` (HTTP 200, the MCP way)
   * with `retryAfterSeconds`. While Redis is unavailable the limits are not
   * enforced (`allow`, default) or every call is refused (`deny`).
   */
  limits?: McpLimits;
}

/** @experimental (ADR 0038) A catalog tool, as `filevora/mcp` describes it. */
export interface McpToolDescriptor {
  name: string;
  title: string;
  description: string;
  mode: McpToolMode;
  scope: McpScope | null;
  operation: FileOperation | null;
  experimental: boolean;
  transports: readonly McpTransportKind[];
  annotations: McpToolAnnotations;
}

/**
 * @experimental (ADR 0038) A fetch-style handler; `close()` releases what the
 * handler holds (in-flight exchanges, the limiter's connection). Mounts
 * unchanged in `expressMiddleware`, `fastifyPlugin`, and `honoHandler`.
 */
export type McpHttpHandler = ((request: Request) => Promise<Response>) & {
  close(): Promise<void>;
};

// Defaults and fixed values live in the catalog (`catalog.mcp.transports.http` in the manifest).
const DEFAULT_MAX_BODY_BYTES = MCP_TRANSPORTS.http.maxBodyBytes.default;
const MAX_BODY_BYTES_LIMIT = MCP_TRANSPORTS.http.maxBodyBytes.max;
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const WELL_KNOWN = MCP_TRANSPORTS.http.protectedResourceMetadataPath;
/** Revisions whose Streamable HTTP transport accepts JSON-RPC batches (2025-06-18 removed them). */
const BATCH_REVISIONS = new Set<string>(MCP_TRANSPORTS.http.batchRevisions);

type HttpState = { runtime: McpRuntime };

function invalid(message: string): never {
  throw fail('INVALID_CONFIG', { message });
}

/** An absolute http(s) URL without credentials or fragment; returns its href. */
function absoluteUrl(value: unknown, label: string): URL {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    invalid(`createFilesMcpHandler ${label} must be an absolute http(s) URL.`);
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== ''
  )
    invalid(
      `createFilesMcpHandler ${label} must be an absolute http(s) URL without credentials or fragment.`,
    );
  return url;
}

/** An exact origin (`scheme://host[:port]`, nothing else), lower-cased. */
function normalizeOrigin(value: unknown): string {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    invalid('createFilesMcpHandler allowedOrigins entries must be origins.');
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username !== '' ||
    url.password !== '' ||
    (url.pathname !== '/' && url.pathname !== '') ||
    url.search !== '' ||
    url.hash !== '' ||
    String(value).replace(/\/$/, '').toLowerCase() !== url.origin
  )
    invalid(
      'createFilesMcpHandler allowedOrigins entries must be exact origins (scheme://host[:port]).',
    );
  return url.origin;
}

/**
 * A hostname as the WHATWG parser normalizes it (lower case, IDN as
 * punycode, IPv4 forms as dotted decimal, IPv6 in brackets) without one
 * trailing dot (`api.example.` names the same DNS host as `api.example`), or
 * `null`.
 */
function hostnameOf(hostHeader: string): string | null {
  if (hostHeader.length === 0 || /[\s/?#@\\,]/.test(hostHeader)) return null;
  try {
    const { hostname } = new URL(`http://${hostHeader}`);
    const name = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
    return name.length === 0 || name.endsWith('.') ? null : name;
  } catch {
    return null;
  }
}

/** A configured `allowedHosts` entry: a hostname without a port (IDN allowed). */
function allowedHostEntry(entry: unknown): string {
  const raw = typeof entry === 'string' ? entry.trim() : '';
  const host = hostnameOf(raw);
  // A port (`api.example:443`, `[::1]:80`) or an empty port (`api.example:`).
  const withoutIpv6 = raw.replace(/^\[[^\]]*\]$/, '');
  if (host === null || /:\d*$/.test(withoutIpv6))
    invalid(
      'createFilesMcpHandler allowedHosts entries must be hostnames without a port.',
    );
  return host;
}

/** `Content-Encoding` values that leave the body as sent (nothing to decompress). */
function identityEncoding(value: string | null): boolean {
  return value === null || /^\s*(identity)?\s*$/i.test(value);
}

/**
 * The principal `authenticate` returned, read once: `id` and `tenantId` are
 * 1..256 characters without control characters (the stdio identity rule), or
 * `null`. Other host fields are kept for the host's own callbacks; the copy is
 * frozen, so no callback can change the identity a call runs under.
 */
function principalOf(value: unknown): Readonly<Principal> | null {
  if (value === null || typeof value !== 'object') return null;
  // Destructuring reads each field exactly once (a getter cannot answer
  // differently to the check and to the copy).
  const { id, tenantId, ...rest } = value as Record<string, unknown>;
  const valid = (item: unknown): item is string =>
    typeof item === 'string' &&
    item.length > 0 &&
    item.length <= MCP_IDENTIFIER_MAX &&
    !MCP_IDENTIFIER_FORBIDDEN.test(item);
  if (!valid(id) || !valid(tenantId)) return null;
  return Object.freeze({ ...rest, id, tenantId });
}

/** Host wiring errors that reach the host's framework (its log) instead of a generic 500. */
const wiringErrors = new WeakSet<object>();

/** Thrown when a framework or middleware read the request body before the handler. */
function bodyAlreadyRead(): never {
  const error = fail('INVALID_CONFIG', {
    message:
      'createFilesMcpHandler got a request whose body was already read. Mount the MCP endpoint before any body parser (express.json(), a Fastify content-type parser, a Hono validator) on that path.',
  });
  wiringErrors.add(error);
  throw error;
}

function normalizeScopes(raw: unknown): McpScope[] {
  if (!Array.isArray(raw)) throw fail('INVALID_CONFIG');
  const set = new Set<string>();
  for (const item of raw) {
    if (
      typeof item !== 'string' ||
      !(MCP_SCOPES as readonly string[]).includes(item)
    )
      throw fail('INVALID_CONFIG');
    set.add(item);
  }
  return MCP_SCOPES.filter((scope) => set.has(scope));
}

function stripBase(pathname: string, basePath: string): string {
  if (!basePath) return pathname;
  if (pathname === basePath) return '/';
  if (pathname.startsWith(`${basePath}/`))
    return pathname.slice(basePath.length);
  return pathname;
}

function jsonResponse(
  body: unknown,
  status: number,
  requestId: string,
  extra?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-request-id': requestId,
      ...extra,
    },
  });
}

/** A JSON-RPC error body with a null id (the shape the SDK uses for transport-level refusals). */
function rpcError(
  status: number,
  code: number,
  message: string,
  requestId: string,
  extra?: Record<string, string>,
): Response {
  return jsonResponse(
    { jsonrpc: '2.0', id: null, error: { code, message } },
    status,
    requestId,
    extra,
  );
}

/** Reads the body up to `cap` bytes; `null` when it is larger. */
async function readCapped(
  request: Request,
  cap: number,
): Promise<Uint8Array | null> {
  const declared = request.headers.get('content-length');
  if (declared !== null && /^\s*\d+\s*$/.test(declared)) {
    if (Number(declared) > cap) {
      await request.body?.cancel().catch(() => {});
      return null;
    }
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Whether a body that parsed to a JSON array was sent under a revision that allows batches. */
function batchAllowed(request: Request, bytes: Uint8Array): boolean {
  let first = 0;
  while (first < bytes.length && /\s/.test(String.fromCharCode(bytes[first]!)))
    first += 1;
  if (bytes[first] !== 0x5b /* [ */) return true;
  const version = request.headers.get('mcp-protocol-version')?.trim();
  return version === undefined || BATCH_REVISIONS.has(version);
}

/**
 * The handler's limiter (D16): Redis-shared on `config.queue.redisUrl` (one
 * lazily created connection, closed by `close()`), in memory when the files
 * instance has no Redis URL. Decisions taken without Redis count in
 * `filevora.mcp.limit.unavailable` and print one warning per circuit opening
 * (no URL, no key).
 */
function handlerLimiter(
  files: Files,
  limits: ReturnType<typeof resolveMcpLimits>,
): McpLimiter {
  const url = files.config?.queue?.redisUrl;
  if (!url) return createMemoryLimiter(limits);
  // The suite shares one Redis and one event loop. A 250ms budget expires
  // during an unrelated stall and the limiter then skips the count.
  const timeoutMs = files.config?.env === 'test' ? 5_000 : undefined;
  return createRedisLimiter({
    url,
    limits,
    ...(timeoutMs !== undefined
      ? { timeoutMs, connectTimeoutMs: timeoutMs }
      : {}),
    onDegraded: (kind, decision) => {
      if (!files.config) return;
      const tel = telemetryFor(files.config);
      if (!tel.metering) return;
      tel.count('filevora.mcp.limit.unavailable', 1, {
        'filevora.mcp.limit': kind,
        'filevora.mcp.limit.decision': decision,
        'filevora.mcp.transport': 'http',
      });
    },
    warn: (line) => process.stderr.write(line),
  });
}

/**
 * @experimental (ADR 0038) Creates the Streamable HTTP MCP endpoint. Every
 * request: well-known metadata (no auth) → Host check → Origin check →
 * `POST` only → body cap → `authenticate` (401 without a principal) →
 * scopes → the SDK's dual-era handler with a per-request server whose
 * identity is that principal. Throws `INVALID_CONFIG` for bad options or a
 * missing MCP SDK peer (with the install hint).
 */
export function createFilesMcpHandler(
  options: McpHandlerOptions,
): McpHttpHandler {
  if (
    !options?.files ||
    typeof options.authenticate !== 'function' ||
    typeof options.authorize !== 'function' ||
    typeof options.policy !== 'function'
  ) {
    invalid(
      'createFilesMcpHandler requires files, authenticate, authorize, and policy.',
    );
  }
  const { files } = options;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (
    !Number.isInteger(maxBodyBytes) ||
    maxBodyBytes < 1 ||
    maxBodyBytes > MAX_BODY_BYTES_LIMIT
  )
    invalid(
      `createFilesMcpHandler maxBodyBytes must be an integer from 1 to ${MAX_BODY_BYTES_LIMIT}.`,
    );
  const basePath = (options.basePath ?? '').replace(/\/$/, '');
  let staticScopes: McpScope[] | undefined;
  if (typeof options.scopes !== 'function') {
    try {
      staticScopes = normalizeScopes(options.scopes ?? ['read']);
    } catch {
      invalid('createFilesMcpHandler scopes accepts read, write, delivery.');
    }
  }
  const scopesFn = typeof options.scopes === 'function' ? options.scopes : null;
  const deliveryOption = options.deliveryBaseUrl;
  if (
    deliveryOption !== undefined &&
    typeof deliveryOption !== 'string' &&
    typeof deliveryOption !== 'function'
  )
    invalid(
      'createFilesMcpHandler deliveryBaseUrl must be a string or a function.',
    );

  const allowedOrigins = new Set(
    (options.allowedOrigins ?? files.config?.mcp?.allowedOrigins ?? []).map(
      normalizeOrigin,
    ),
  );
  const resourceMetadataUrl =
    options.resourceMetadataUrl === undefined
      ? undefined
      : absoluteUrl(options.resourceMetadataUrl, 'resourceMetadataUrl').href;
  let metadataDocument: Record<string, unknown> | undefined;
  let resourceUrl: URL | undefined;
  if (options.protectedResource !== undefined) {
    const pr = options.protectedResource;
    resourceUrl = absoluteUrl(pr?.resource, 'protectedResource.resource');
    if (
      !Array.isArray(pr.authorizationServers) ||
      pr.authorizationServers.length === 0
    )
      invalid(
        'createFilesMcpHandler protectedResource.authorizationServers needs at least one issuer URL.',
      );
    const stringList = (value: unknown, label: string): string[] => {
      if (
        !Array.isArray(value) ||
        value.some((item) => typeof item !== 'string' || item.length === 0)
      )
        invalid(
          `createFilesMcpHandler protectedResource.${label} must be a list of strings.`,
        );
      return [...(value as string[])];
    };
    metadataDocument = {
      resource: resourceUrl.href,
      authorization_servers: pr.authorizationServers.map(
        (issuer) =>
          absoluteUrl(issuer, 'protectedResource.authorizationServers').href,
      ),
      ...(pr.scopesSupported !== undefined
        ? {
            scopes_supported: stringList(pr.scopesSupported, 'scopesSupported'),
          }
        : {}),
      ...(pr.bearerMethodsSupported !== undefined
        ? {
            bearer_methods_supported: stringList(
              pr.bearerMethodsSupported,
              'bearerMethodsSupported',
            ),
          }
        : {}),
      ...(pr.resourceDocumentation !== undefined
        ? {
            resource_documentation: absoluteUrl(
              pr.resourceDocumentation,
              'protectedResource.resourceDocumentation',
            ).href,
          }
        : {}),
    };
  }

  let allowedHosts: Set<string>;
  if (options.allowedHosts !== undefined) {
    if (!Array.isArray(options.allowedHosts))
      invalid(
        'createFilesMcpHandler allowedHosts must be a list of hostnames.',
      );
    allowedHosts = new Set(options.allowedHosts.map(allowedHostEntry));
  } else {
    allowedHosts = new Set(LOOPBACK_HOSTS);
    const addFrom = (value: string | undefined): void => {
      if (value === undefined) return;
      try {
        const host = hostnameOf(new URL(value).host);
        if (host !== null) allowedHosts.add(host);
      } catch {
        // Not a URL: contributes no host.
      }
    };
    addFrom(files.config?.publicBaseUrl);
    if (typeof deliveryOption === 'string') addFrom(deliveryOption);
    for (const origin of allowedOrigins) addFrom(origin);
    addFrom(resourceUrl?.href);
    addFrom(resourceMetadataUrl);
  }

  const limits = resolveMcpLimits(
    files.config?.mcp,
    options.limits,
    'createFilesMcpHandler limits',
  );
  const sdk = requireMcpSdk();
  /** Per-request state, keyed by the `authInfo` object the SDK hands to the factory unchanged. */
  const states = new WeakMap<object, HttpState>();
  const silent = (): void => {};
  const sdkHandler = sdk.server.createMcpHandler(
    (ctx) => {
      const state = ctx.authInfo ? states.get(ctx.authInfo) : undefined;
      // Only requests that passed `authenticate` below reach the SDK.
      if (!state) throw new Error('Unauthenticated MCP request.');
      return buildMcpServer(sdk, state.runtime);
    },
    {
      legacy: 'stateless',
      maxRequestBodySize: maxBodyBytes,
      // No subscriptions (D11): `subscriptions/listen` is refused in-band
      // instead of holding an idle stream open per request.
      maxSubscriptions: 0,
      // HTTP never writes request data to a log.
      onerror: silent,
      logger: { warn: silent },
    },
  );
  const limiter = handlerLimiter(files, limits);
  let closed = false;

  const unauthorized = (requestId: string): Response =>
    jsonResponse(
      {
        error: 'invalid_token',
        error_description: 'Authentication is required.',
      },
      401,
      requestId,
      {
        'www-authenticate':
          resourceMetadataUrl !== undefined
            ? `Bearer resource_metadata="${resourceMetadataUrl}"`
            : 'Bearer',
      },
    );
  const forbidden = (requestId: string): Response =>
    rpcError(403, -32000, 'Forbidden.', requestId);

  const originAllowed = (request: Request, hostHeader: string): boolean => {
    const origin = request.headers.get('origin');
    if (origin === null) {
      // No Origin: a non-browser client. A browser that omits it still says
      // where the request came from in Sec-Fetch-Site (Fetch Metadata).
      const site = request.headers.get('sec-fetch-site');
      return site === null || site === 'same-origin' || site === 'none';
    }
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      return false;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
    if (allowedOrigins.has(url.origin)) return true;
    // Same origin: the Origin names the host (and port) the request was sent to.
    let host: URL;
    try {
      host = new URL(`${url.protocol}//${hostHeader}`);
    } catch {
      return false;
    }
    return host.host === url.host;
  };

  const handle = async (incoming: Request): Promise<Response> => {
    const requestId = createRequestId();
    try {
      if (closed)
        return rpcError(503, -32000, 'The MCP handler is closed.', requestId);
      const url = new URL(incoming.url);
      const method = incoming.method.toUpperCase();
      // 1. RFC 9728 metadata (public, no authentication).
      const pathname = stripBase(url.pathname, basePath);
      if (
        metadataDocument !== undefined &&
        (method === 'GET' || method === 'HEAD') &&
        (pathname === WELL_KNOWN || pathname.startsWith(`${WELL_KNOWN}/`))
      ) {
        const response = jsonResponse(metadataDocument, 200, requestId, {
          'cache-control': 'max-age=300',
          'access-control-allow-origin': '*',
        });
        return method === 'HEAD'
          ? new Response(null, {
              status: 200,
              headers: response.headers,
            })
          : response;
      }
      // 2. Host (DNS rebinding).
      const hostHeader = incoming.headers.get('host') ?? url.host;
      const hostname = hostnameOf(hostHeader.trim().toLowerCase());
      if (hostname === null || !allowedHosts.has(hostname))
        return forbidden(requestId);
      // 3. Origin (browsers): same origin or an allowed exact origin.
      if (!originAllowed(incoming, hostHeader.trim().toLowerCase()))
        return forbidden(requestId);
      // 4. Method: the endpoint is stateless (D4), so only POST.
      if (method !== 'POST')
        return rpcError(405, -32000, 'Method not allowed.', requestId, {
          allow: 'POST',
        });
      // 5. Body cap (with or without Content-Length). A compressed body is
      // refused: nothing here inflates it, so the cap stays the real size.
      if (!identityEncoding(incoming.headers.get('content-encoding')))
        return rpcError(
          415,
          -32000,
          'Unsupported Media Type: Content-Encoding must be identity',
          requestId,
        );
      if (incoming.bodyUsed) bodyAlreadyRead();
      const bytes = await readCapped(incoming, maxBodyBytes);
      if (bytes === null)
        return rpcError(
          413,
          -32000,
          `Payload Too Large: Request body must not exceed ${maxBodyBytes} bytes`,
          requestId,
        );
      // The host callbacks get their own copy, so a callback that reads the
      // body cannot starve the SDK of it.
      const rebuild = (): Request =>
        new Request(incoming.url, {
          method: 'POST',
          headers: incoming.headers,
          body: bytes,
          signal: incoming.signal,
        });
      const request = rebuild();
      // 6. Authenticate: fail closed (a throw is a 401, never details).
      let frozen: Readonly<Principal> | null;
      try {
        frozen = principalOf(await options.authenticate(request));
      } catch {
        frozen = null;
      }
      if (frozen === null) return unauthorized(requestId);
      // 7. Scopes.
      let scopes: McpScope[];
      try {
        scopes =
          staticScopes ??
          normalizeScopes(await scopesFn!({ principal: frozen, request }));
      } catch {
        return rpcError(500, -32603, 'Internal server error', requestId);
      }
      // JSON-RPC batches exist only up to the 2025-03-26 revision.
      if (!batchAllowed(request, bytes))
        return rpcError(
          400,
          -32600,
          'Bad Request: JSON-RPC batches are not supported by this protocol revision',
          requestId,
        );
      // 8. Limits are counted per tool call / resource read by the registry,
      //    through this handler's limiter (D16).
      // 9. Delegate with a per-request runtime bound to this principal.
      const runtime: McpRuntime = {
        transport: 'http',
        config: files.config ?? null,
        options: {},
        env: process.env,
        identity: { principal: frozen, source: 'http-authenticate' },
        scopes,
        authorize: (input) => options.authorize({ ...input, request }),
        ...(options.authorizeMany
          ? { authorizeMany: options.authorizeMany }
          : {}),
        policy: (input) =>
          options.policy({ principal: input.principal, request }),
        ...(deliveryOption !== undefined
          ? {
              deliveryBaseUrl: () => {
                if (typeof deliveryOption === 'string') return deliveryOption;
                try {
                  const value = deliveryOption(request);
                  return typeof value === 'string' ? value : undefined;
                } catch {
                  return undefined;
                }
              },
            }
          : {}),
        files,
        limits,
        limiter,
        // HTTP never writes request data to stderr.
        stderr: silent,
      };
      const authInfo = {
        token: '',
        clientId: frozen.id,
        scopes: [...scopes],
      };
      states.set(authInfo, { runtime });
      const response = await sdkHandler.fetch(rebuild(), { authInfo });
      try {
        response.headers.set('x-request-id', requestId);
      } catch {
        // Immutable headers: the response is returned as is.
      }
      return response;
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        wiringErrors.has(error)
      )
        throw error;
      return rpcError(500, -32603, 'Internal server error', requestId);
    }
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await sdkHandler.close();
    await limiter.close();
  };
  return Object.assign(handle, { close });
}
