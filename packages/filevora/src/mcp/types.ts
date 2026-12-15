import type { ResolvedConfig } from '../config/load.js';
import type { FilesOptions } from '../config/schema.js';
import type { Files } from '../server/index.js';
import type {
  AuthorizeMany,
  FileOperation,
  Principal,
  UploadPolicy,
} from '../types/index.js';
import type { McpScope, McpTransportKind } from './catalog.js';
import type { McpIdentity } from './identity.js';
import type { McpLimiter, ResolvedMcpLimits } from './limits.js';

/**
 * SDK-free types shared by the MCP registry, the tool handlers, and the
 * transports. Kept apart from `registry.ts` so the handlers can import them
 * without an import cycle (`pnpm circular` counts type imports).
 */

/** Input of the MCP `authorize` hook: one call per `data` tool call (ADR 0038, D9). */
export interface McpAuthorizeInput {
  principal: Principal;
  /** The HTTP operation name of the tool (`file.list`, `jobs.retry`, `usage.read.owner`, ...). */
  operation: FileOperation;
  /** Always `null`: MCP authorizes the operation before any file is read. */
  file: null;
  /** The HTTP request (HTTP transport only). */
  request?: Request;
  via: 'mcp';
  /** The catalog tool name, or the resource name (`file`, `file_text`) for a resource list or read. */
  tool: string;
  /** For a resource list or read: the resource URI template (never the requested URI, like tool arguments are never passed). */
  resource?: string;
}

/** Allow (`true`) or deny a `data` tool call. A throw counts as a deny. */
export type McpAuthorize = (
  input: McpAuthorizeInput,
) => boolean | Promise<boolean>;

/** Server-owned upload limits for a principal (`RequestContext.policy`). */
export type McpPolicy = (input: {
  principal: Principal;
  request?: Request;
}) => UploadPolicy | Promise<UploadPolicy>;

/**
 * The directory `upload_local_file` may read from: its `realpath` and the
 * device/inode it had when the server started (a replaced root is refused).
 */
export interface McpUploadRoot {
  real: string;
  dev: number;
  ino: number;
}

export interface McpRuntime {
  transport: McpTransportKind;
  /** The server's own resolved config; `null` when it does not resolve (diagnostics still work). */
  config: ResolvedConfig | null;
  /** Why `config` is `null`: code and (redacted) message. */
  configError?: { code: string; message: string };
  /** The options overlay the config was resolved from (stdio: the CLI flags). */
  options: FilesOptions;
  /** The server's own environment (never tool arguments). */
  env: NodeJS.ProcessEnv;
  /** The server-configured (stdio) or authenticated (HTTP) identity; `null` when none is configured. */
  identity: McpIdentity | null;
  /** Granted scopes: they decide which `data` tools are registered. */
  scopes: readonly McpScope[];
  /** Decides every `data` tool call (stdio default: allow; scopes gate). */
  authorize: McpAuthorize;
  /** Optional batch per-file authorization for bulk/archive (1.8.0). */
  authorizeMany?: AuthorizeMany;
  /** Optional upload policy for `RequestContext.policy`. */
  policy?: McpPolicy;
  /**
   * Absolute base URL of the host's files handler, for links minted by the
   * delivery tools (D9). When absent, `config.publicBaseUrl` is used; with
   * neither, the delivery tools answer `INVALID_CONFIG` (never the service's
   * `http://localhost` fallback). The HTTP transport passes the request.
   */
  deliveryBaseUrl?: (request?: Request) => string | undefined;
  /**
   * The resolved upload root of `upload_local_file` (stdio only, D18). Set
   * only by `filevora mcp --upload-root` / `FILEVORA_MCP_UPLOAD_ROOT`; when
   * absent the tool is not registered. Never revealed to the model.
   */
  uploadRoot?: McpUploadRoot;
  /** Lazily created from `config` on the first `data` call; closed by the owner of the runtime. */
  files?: Files;
  /**
   * Rate and concurrency limits (D16): in memory on stdio (per process),
   * Redis-shared over HTTP (per principal across instances). Absent: no limits
   * (the test shim). Owned and closed by the transport.
   */
  limiter?: McpLimiter;
  /** Effective limits (`maxResults` overrides `config.mcp.maxResults`). */
  limits?: ResolvedMcpLimits;
  /** Diagnostics sink. Never stdout on stdio. */
  stderr: (line: string) => void;
}

export interface McpProgress {
  progress: number;
  total?: number;
  message?: string;
}

export interface McpCallContext {
  runtime: McpRuntime;
  signal: AbortSignal;
  /** Present when the client asked for progress (it sent a progress token). */
  progress?: (update: McpProgress) => Promise<void>;
}

/** What a `data` tool handler receives besides its arguments. */
export interface McpDataContext extends McpCallContext {
  identity: McpIdentity;
  files: Files;
  /** `RequestContext` for the service call (principal, owner, policy). */
  request: {
    principal: Principal;
    ownerId?: string;
    policy?: UploadPolicy;
    authorizeMany?: AuthorizeMany;
  };
  /** Runs an extra `authorize` check (e.g. `usage.read.owner`); throws `FORBIDDEN` on deny. */
  authorizeExtra: (operation: FileOperation) => Promise<void>;
}

// A type alias (not an interface) so it is assignable to the SDK's indexed result type.
export type McpToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: true;
};

export type McpToolHandler = (
  args: Record<string, unknown>,
  ctx: McpCallContext,
) => Promise<McpToolResult>;

export type McpDataToolHandler = (
  args: Record<string, unknown>,
  ctx: McpDataContext,
) => Promise<McpToolResult>;
