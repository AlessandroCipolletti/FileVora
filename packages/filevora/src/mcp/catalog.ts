import type { FileOperation } from '../types/index.js';

/**
 * The MCP tool catalog (ADR 0038): pure data, no SDK, no service imports. The
 * manifest, the docs generator, the stdio server, and the HTTP handler all read
 * it. Array order is the order `tools/list` returns (deterministic).
 */

export type McpScope = 'read' | 'write' | 'delivery';
/** `legacy` is interim (1.6.0 step 01): step 02b turns those tools into `data` tools. */
export type McpToolMode = 'diag' | 'legacy' | 'data';
export type McpTransportKind = 'stdio' | 'http';

export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

/** A JSON Schema (2020-12) object schema, as sent in `tools/list`. */
export interface JsonSchemaObject {
  type: 'object';
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
  [keyword: string]: unknown;
}

export interface McpToolSpec {
  name: string;
  title: string;
  description: string;
  mode: McpToolMode;
  /** `null` for `diag` and `legacy` tools. */
  scope: McpScope | null;
  /** The `authorize()` operation; `null` for `diag` and `legacy` tools. */
  operation: FileOperation | null;
  /** `true` when the description carries the `[Experimental]` prefix. */
  experimental: boolean;
  transports: readonly McpTransportKind[];
  /** Counts toward `maxConcurrentOperations` (step 06). */
  long?: boolean;
  annotations: McpToolAnnotations;
  inputSchema: JsonSchemaObject;
  outputSchema?: JsonSchemaObject;
}

export const MCP_SERVER_NAME = 'filevora';

/**
 * Protocol revisions served (D3). `modern` is negotiated per request through
 * `server/discover`; `legacy` through `initialize`. Mirrors the lists of the
 * MCP server SDK peer (2.5.0); `test/mcp-transport.test.ts` compares them with
 * what the SDK answers.
 */
export const MCP_PROTOCOL_VERSIONS = {
  modern: ['2026-07-28'],
  legacy: [
    '2025-11-25',
    '2025-06-18',
    '2025-03-26',
    '2024-11-05',
    '2024-10-07',
  ],
} as const;

const READ_ONLY: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const STDIO_ONLY: readonly McpTransportKind[] = ['stdio'];
const ALL_TRANSPORTS: readonly McpTransportKind[] = ['stdio', 'http'];

export const MCP_TOOL_SPECS: readonly McpToolSpec[] = [
  {
    name: 'manifest_lookup',
    title: 'Look up the Filevora manifest',
    description:
      'Read the Filevora capability manifest, or one catalog section.',
    mode: 'diag',
    scope: null,
    operation: null,
    experimental: false,
    transports: ALL_TRANSPORTS,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        section: {
          type: 'string',
          description:
            'catalog.exports, catalog.endpoints, catalog.env, catalog.errors, catalog.progress, or features',
        },
      },
    },
  },
  {
    name: 'validate_config',
    title: 'Validate the Filevora configuration',
    description: 'Validate Filevora configuration. Pass env as a string map.',
    mode: 'diag',
    scope: null,
    operation: null,
    experimental: false,
    transports: STDIO_ONLY,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: { env: { type: 'object' } },
    },
  },
  {
    name: 'doctor',
    title: 'Run filevora doctor',
    description: 'Run filevora doctor and return the check report.',
    mode: 'diag',
    scope: null,
    operation: null,
    experimental: false,
    transports: STDIO_ONLY,
    // Not read-only: doctor applies idempotent migrations.
    annotations: { ...READ_ONLY, readOnlyHint: false },
    inputSchema: { type: 'object', properties: { env: { type: 'object' } } },
  },
  {
    name: 'list_files',
    title: 'Validate a file list query',
    description:
      'Validate GET /files filters and return the query to send. Does not open the database. Tag filters do not need a Gemini key. q, descriptionStatus, and hasDescription need FILEVORA_GEMINI_API_KEY. favorited is per principal. Use trashed=only to list trash, trashed=include to include trashed with live files (default exclude). MCP does not expose trash, restore, purge, or empty-trash mutations.',
    mode: 'legacy',
    scope: null,
    operation: null,
    experimental: false,
    transports: STDIO_ONLY,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        env: { type: 'object' },
        query: {
          type: 'object',
          description:
            'type (image, video, document, audio, text), createdFrom, createdTo, updatedFrom, updatedTo, tags, tagsAll, tagCategory, q, mime, filename, sizeMin, sizeMax, durationMin, durationMax, widthMin, heightMin, status, descriptionStatus, visibility, preset, hasDescription, favorited, includeHidden, trashed (exclude|include|only), sort (including trashedAt), order, limit, cursor',
        },
      },
    },
  },
  {
    name: 'semantic_search_files',
    title: 'Semantic file search',
    description:
      '[Experimental] Semantic search over described files in natural language, any language. Excluded from the 1.0 semver stability promise. Runs the search live against FILEVORA_DATABASE_URL with FILEVORA_GEMINI_API_KEY from this process env (or env). Returns { items: [{ score, file }], nextCursor, meta }. Use list_files for exact tag, date, or text filters.',
    mode: 'legacy',
    scope: null,
    operation: null,
    experimental: true,
    transports: STDIO_ONLY,
    // The query text is sent to Gemini.
    annotations: { ...READ_ONLY, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        tenantId: {
          type: 'string',
          description: 'Tenant whose assets are searched. Required.',
        },
        query: { type: 'string', description: '1 to 2000 characters.' },
        type: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['image', 'video', 'document', 'audio'],
          },
        },
        createdFrom: { type: 'string' },
        createdTo: { type: 'string' },
        visibility: { type: 'string', enum: ['public', 'private'] },
        mime: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        tagsAll: { type: 'array', items: { type: 'string' } },
        minScore: {
          type: 'number',
          description:
            'Minimum cosine similarity, 0 to 1. Default FILEVORA_SEMANTIC_SEARCH_MIN_SCORE.',
        },
        maxResults: {
          type: 'number',
          description:
            'Hard cap across all pages, 1 to 1000. Default FILEVORA_SEMANTIC_SEARCH_MAX_RESULTS.',
        },
        limit: { type: 'number', description: 'Page size, 1 to 100.' },
        cursor: {
          type: 'string',
          description: 'nextCursor of the previous page.',
        },
        env: { type: 'object' },
      },
      required: ['tenantId', 'query'],
    },
  },
  {
    name: 'describe_file',
    title: 'File description status',
    description:
      'Say whether Gemini file descriptions can run for this env, and the POST /files/:fileId/describe contract. Does not call Gemini or upload a file.',
    mode: 'legacy',
    scope: null,
    operation: null,
    experimental: false,
    transports: STDIO_ONLY,
    // Step 01 meaning (a status report). Step 02b gives the name its write meaning.
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: { env: { type: 'object' } },
    },
  },
  {
    name: 'get_usage',
    title: 'Read storage usage',
    description:
      'Read tenant storage usage and quota (GET /usage / files.getUsage). Requires tenantId. Optional ownerId narrows to one owner; fresh=true bypasses the Redis usage cache. Quota enforcement never uses the cache.',
    mode: 'legacy',
    scope: null,
    operation: null,
    experimental: false,
    transports: STDIO_ONLY,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        tenantId: {
          type: 'string',
          description: 'Tenant whose usage is reported. Required.',
        },
        ownerId: {
          type: 'string',
          description: 'Optional owner scope inside the tenant.',
        },
        fresh: {
          type: 'boolean',
          description: 'Bypass the Redis usage cache.',
        },
        env: { type: 'object' },
      },
      required: ['tenantId'],
    },
  },
  {
    name: 'list_jobs',
    title: 'List processing jobs',
    description:
      'List durable processing jobs for a tenant (GET /jobs / files.listJobs). Never returns payloads or secrets. Optional state, type, fileId filters.',
    mode: 'legacy',
    scope: null,
    operation: null,
    experimental: false,
    transports: STDIO_ONLY,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        tenantId: { type: 'string' },
        state: { type: 'string' },
        type: { type: 'string' },
        fileId: { type: 'string' },
        limit: { type: 'number' },
        cursor: { type: 'string' },
        env: { type: 'object' },
      },
      required: ['tenantId'],
    },
  },
  {
    name: 'get_job',
    title: 'Get a processing job',
    description:
      'Get one job by id for a tenant (GET /jobs/:jobId). Returns a redacted JobSummary; never includes webhook secrets or signed URLs.',
    mode: 'legacy',
    scope: null,
    operation: null,
    experimental: false,
    transports: STDIO_ONLY,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        tenantId: { type: 'string' },
        jobId: { type: 'string' },
        env: { type: 'object' },
      },
      required: ['tenantId', 'jobId'],
    },
  },
  {
    name: 'list_events',
    title: 'List events',
    description:
      'Poll the durable event log for a tenant (GET /events / files.listEvents). Payloads never include signed URLs. Optional after cursor, types, fileId.',
    mode: 'legacy',
    scope: null,
    operation: null,
    experimental: false,
    transports: STDIO_ONLY,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        tenantId: { type: 'string' },
        after: { type: 'string' },
        types: { type: 'string', description: 'Comma-separated event types.' },
        fileId: { type: 'string' },
        limit: { type: 'number' },
        env: { type: 'object' },
      },
      required: ['tenantId'],
    },
  },
  {
    name: 'retry_job',
    title: 'Retry a job',
    description:
      'Retry one failed/cancelled/lost job for a tenant (POST /jobs/:jobId/retry). Enqueues a new job with retry_of. Never use for bulk or cross-tenant retries.',
    mode: 'legacy',
    scope: null,
    operation: null,
    experimental: false,
    transports: STDIO_ONLY,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tenantId: { type: 'string' },
        jobId: { type: 'string' },
        env: { type: 'object' },
      },
      required: ['tenantId', 'jobId'],
    },
  },
  {
    name: 'get_hls_info',
    title: 'Read HLS package metadata',
    description:
      "[Experimental] Read a video file's HLS package metadata (renditions, segment length, bytes). Requires tenantId and fileId. Returns no URLs. Excluded from the 1.0 semver stability promise. Read-only: there is no MCP tool that encodes HLS.",
    mode: 'legacy',
    scope: null,
    operation: null,
    experimental: true,
    transports: STDIO_ONLY,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        tenantId: { type: 'string' },
        fileId: { type: 'string' },
        env: { type: 'object' },
      },
      required: ['tenantId', 'fileId'],
    },
  },
];

/** Tools and operations that are never exposed over MCP, in any scope or mode (master plan rule 0.5). */
export const MCP_NEVER_EXPOSED: {
  tools: readonly string[];
  operations: readonly FileOperation[];
} = {
  tools: [
    'delete_file',
    'purge_file',
    'empty_trash',
    'retry_jobs',
    'cancel_job',
    'retention_cleanup',
    'replay_events',
    'export_metadata',
    'import_metadata',
    'revoke_urls',
    'register_webhook',
    'set_config',
  ],
  operations: [
    'file.delete',
    'file.purge',
    'trash.empty',
    'jobs.retry.bulk',
    'jobs.cancel',
    'retention.run',
    'metadata.export',
    'metadata.import',
    'webhook.register',
    'delivery.revoke',
  ],
};

/**
 * The catalog entries a server registers. `diag` tools are always selected; a
 * `data` tool needs its scope in `scopes`; a transport filter drops tools that
 * are not served on that transport. Interim (1.6.0 step 02a, removed in 02b):
 * the step-01 `legacy` tools, which still read a tenant from their arguments,
 * are selected only when no server identity is configured (`identity` false),
 * so a configured tenant never coexists with a model-chosen one.
 */
export function toolSpecs(filter: {
  mode?: McpToolMode;
  /** A server-configured (stdio) or authenticated (HTTP) identity is present. */
  identity?: boolean;
  scopes?: readonly McpScope[];
  transport?: McpTransportKind;
}): McpToolSpec[] {
  return MCP_TOOL_SPECS.filter((spec) => {
    if (filter.mode && spec.mode !== filter.mode) return false;
    if (filter.transport && !spec.transports.includes(filter.transport))
      return false;
    if (spec.mode === 'legacy') return filter.identity !== true;
    if (spec.mode === 'data')
      return spec.scope !== null && (filter.scopes ?? []).includes(spec.scope);
    return true;
  });
}
