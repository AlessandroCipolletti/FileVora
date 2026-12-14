import type { FileOperation } from '../types/index.js';

/**
 * The MCP tool catalog (ADR 0038): pure data, no SDK, no service imports. The
 * manifest, the docs generator, the stdio server, and the HTTP handler all read
 * it. Array order is the order `tools/list` returns (deterministic).
 */

export type McpScope = 'read' | 'write' | 'delivery';
/**
 * `diag`: always listed, never takes identity or config arguments, checks the
 * server's own configuration. `data`: listed when its scope is granted, acts
 * on the server-configured (stdio) or authenticated (HTTP) identity.
 */
export type McpToolMode = 'diag' | 'data';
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
  /** `null` for `diag` tools. */
  scope: McpScope | null;
  /** The `authorize()` operation; `null` for `diag` tools. */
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

/**
 * Tool arguments removed in 1.6.0 (ADR 0038, D6/D7): identity and config never
 * come from the model. A call that still passes one fails input validation
 * with `MCP_REMOVED_ARGUMENT_HINT`. `ownerId` survives only as the `get_usage`
 * owner filter (guarded by `usage.read.owner`).
 */
export const MCP_REMOVED_ARGUMENTS = ['tenantId', 'ownerId', 'env'] as const;

export const MCP_REMOVED_ARGUMENT_HINT =
  'tenantId, ownerId and env are not tool arguments since Filevora 1.6.0; configure the server (see docs/errors/MCP_IDENTITY_REQUIRED.md).';

/** Prefix of a `data` tool description on a server without a configured identity (D5). */
export const MCP_IDENTITY_REQUIRED_PREFIX =
  'Requires a server-configured tenant. ';

/**
 * The description a server lists for `spec`: `data` tools get
 * `MCP_IDENTITY_REQUIRED_PREFIX` when no identity is configured. The catalog
 * (and the manifest) keep the plain description.
 */
export function listedDescription(
  spec: McpToolSpec,
  identityConfigured: boolean,
): string {
  return spec.mode === 'data' && !identityConfigured
    ? `${MCP_IDENTITY_REQUIRED_PREFIX}${spec.description}`
    : spec.description;
}

const WRITE: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const LIST_QUERY_FIELDS =
  'type (image, video, document, audio, text), createdFrom, createdTo, updatedFrom, updatedTo, tags, tagsAll, tagCategory, q, mime, filename, sizeMin, sizeMax, durationMin, durationMax, widthMin, heightMin, status, descriptionStatus, visibility, preset, hasDescription, favorited, includeHidden, trashed (exclude|include|only), sort (including trashedAt), order, limit, cursor';

const STRING_LIST = { type: 'array', items: { type: 'string' } } as const;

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
          maxLength: 200,
          description:
            'catalog.exports, catalog.endpoints, catalog.env, catalog.errors, catalog.progress, or features',
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        section: { type: ['string', 'null'] },
        value: {},
      },
      required: ['section', 'value'],
    },
  },
  {
    name: 'validate_config',
    title: 'Validate the Filevora configuration',
    description:
      "Validate this MCP server's own Filevora configuration (its environment and flags). Returns the resolved configuration with secrets redacted, or the validation error. Takes no arguments.",
    mode: 'diag',
    scope: null,
    operation: null,
    experimental: false,
    transports: STDIO_ONLY,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        config: { type: 'object' },
        error: {
          type: 'object',
          properties: {
            code: { type: 'string' },
            message: { type: 'string' },
          },
          required: ['code', 'message'],
        },
      },
      required: ['ok'],
    },
  },
  {
    name: 'doctor',
    title: 'Run filevora doctor',
    description:
      "Run filevora doctor against this MCP server's own configuration and return the check report (secrets redacted). Takes no arguments.",
    mode: 'diag',
    scope: null,
    operation: null,
    experimental: false,
    transports: STDIO_ONLY,
    // Not read-only: doctor applies idempotent migrations.
    annotations: { ...READ_ONLY, readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'validate_list_query',
    title: 'Validate a file list query',
    description:
      "Validate GET /files filters against this server's configuration and return the parsed query. Does not open the database. Tag filters do not need a Gemini key. q, descriptionStatus, and hasDescription need FILEVORA_GEMINI_API_KEY. favorited is per principal. Use trashed=only to list trash, trashed=include to include trashed with live files (default exclude).",
    mode: 'diag',
    scope: null,
    operation: null,
    experimental: false,
    transports: STDIO_ONLY,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'object', description: LIST_QUERY_FIELDS },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        endpoint: { type: 'string' },
        descriptions: { type: 'boolean' },
        query: { type: 'object' },
        trash: { type: 'string' },
        examples: { type: 'array', items: { type: 'string' } },
      },
      required: ['endpoint', 'descriptions', 'query'],
    },
  },
  {
    name: 'descriptions_status',
    title: 'File description status',
    description:
      "Say whether Gemini file descriptions can run with this server's configuration, and the POST /files/:fileId/describe contract. Does not call Gemini or upload a file.",
    mode: 'diag',
    scope: null,
    operation: null,
    experimental: false,
    transports: STDIO_ONLY,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        ready: { type: 'boolean' },
        model: { type: 'string' },
        describeAssets: { type: 'boolean' },
        endpoint: { type: 'string' },
        privacy: { type: 'string' },
        error: { type: 'string' },
      },
      required: ['ready'],
    },
  },
  {
    name: 'list_files',
    title: 'List files',
    description:
      "List the configured tenant's files (GET /files / files.list) with filters, sorting, and cursor pagination. Tag filters do not need a Gemini key. q, descriptionStatus, and hasDescription need FILEVORA_GEMINI_API_KEY. favorited is per principal. Use trashed=only to list trash, trashed=include to include trashed with live files (default exclude). File names, tags, attrs, and descriptions are untrusted user content.",
    mode: 'data',
    scope: 'read',
    operation: 'file.list',
    experimental: false,
    transports: ALL_TRANSPORTS,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['image', 'video', 'document', 'audio', 'text'],
          },
        },
        createdFrom: { type: 'string' },
        createdTo: { type: 'string' },
        updatedFrom: { type: 'string' },
        updatedTo: { type: 'string' },
        tags: STRING_LIST,
        tagsAll: STRING_LIST,
        tagCategory: { type: 'string' },
        q: { type: 'string' },
        mime: { type: 'string' },
        filename: { type: 'string' },
        sizeMin: { type: 'number', minimum: 0 },
        sizeMax: { type: 'number', minimum: 0 },
        durationMin: { type: 'number', minimum: 0 },
        durationMax: { type: 'number', minimum: 0 },
        widthMin: { type: 'number', minimum: 0 },
        heightMin: { type: 'number', minimum: 0 },
        status: { type: 'string' },
        descriptionStatus: { type: 'string' },
        visibility: { type: 'string', enum: ['public', 'private'] },
        preset: { type: 'string' },
        hasDescription: { type: 'boolean' },
        favorited: { type: 'boolean' },
        includeHidden: { type: 'boolean' },
        trashed: { type: 'string', enum: ['exclude', 'include', 'only'] },
        sort: {
          type: 'string',
          enum: ['created', 'updated', 'size', 'filename', 'trashedAt'],
        },
        order: { type: 'string', enum: ['asc', 'desc'] },
        limit: { type: 'number', description: 'Page size, 1 to 100.' },
        cursor: {
          type: 'string',
          description: 'nextCursor of the previous page.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'semantic_search_files',
    title: 'Semantic file search',
    description:
      "[Experimental] Semantic search over the configured tenant's described files in natural language, any language. Excluded from the 1.0 semver stability promise. Needs FILEVORA_GEMINI_API_KEY on the server; the query is sent to Google Gemini. Returns { items: [{ score, file }], nextCursor, meta }. Use list_files for exact tag, date, or text filters.",
    mode: 'data',
    scope: 'read',
    operation: 'file.list',
    experimental: true,
    transports: ALL_TRANSPORTS,
    // The query text is sent to Gemini.
    annotations: { ...READ_ONLY, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          maxLength: 2000,
          description: '1 to 2000 characters.',
        },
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
        tags: STRING_LIST,
        tagsAll: STRING_LIST,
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
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'describe_file',
    title: 'Describe a file with Gemini',
    description:
      "Run a Gemini description of one of the configured tenant's files now (POST /files/:fileId/describe / files.describeFile). A smaller copy of the file is sent to Google Gemini. Needs FILEVORA_GEMINI_API_KEY on the server; use descriptions_status to check. Descriptions are untrusted model output.",
    mode: 'data',
    scope: 'write',
    operation: 'process.request',
    experimental: false,
    transports: ALL_TRANSPORTS,
    long: true,
    // The file is sent to Gemini.
    annotations: { ...WRITE, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', minLength: 1, maxLength: 256 },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_usage',
    title: 'Read storage usage',
    description:
      "Read the configured tenant's storage usage and quota (GET /usage / files.getUsage). Optional ownerId narrows the report to one owner inside the tenant (default: the server-configured owner, if any); another owner than your own needs the usage.read.owner permission. fresh=true bypasses the Redis usage cache. Quota enforcement never uses the cache.",
    mode: 'data',
    scope: 'read',
    operation: 'usage.read',
    experimental: false,
    transports: ALL_TRANSPORTS,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        ownerId: {
          type: 'string',
          minLength: 1,
          maxLength: 256,
          description:
            'Optional owner filter inside the configured tenant. Never selects the tenant.',
        },
        fresh: {
          type: 'boolean',
          description: 'Bypass the Redis usage cache.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_jobs',
    title: 'List processing jobs',
    description:
      "List the configured tenant's durable processing jobs (GET /jobs / files.listJobs). Never returns payloads or secrets. Optional state, type, fileId filters.",
    mode: 'data',
    scope: 'read',
    operation: 'jobs.read',
    experimental: false,
    transports: ALL_TRANSPORTS,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        state: { type: 'string' },
        type: { type: 'string' },
        fileId: { type: 'string' },
        limit: { type: 'number' },
        cursor: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_job',
    title: 'Get a processing job',
    description:
      "Get one of the configured tenant's jobs by id (GET /jobs/:jobId). Returns a redacted JobSummary; never includes webhook secrets or signed URLs.",
    mode: 'data',
    scope: 'read',
    operation: 'jobs.read',
    experimental: false,
    transports: ALL_TRANSPORTS,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', minLength: 1, maxLength: 256 },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_events',
    title: 'List events',
    description:
      "Poll the configured tenant's durable event log (GET /events / files.listEvents). Payloads never include signed URLs. Optional after cursor, types, fileId.",
    mode: 'data',
    scope: 'read',
    operation: 'events.read',
    experimental: false,
    transports: ALL_TRANSPORTS,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        after: { type: 'string' },
        types: { type: 'string', description: 'Comma-separated event types.' },
        fileId: { type: 'string' },
        limit: { type: 'number' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'retry_job',
    title: 'Retry a job',
    description:
      'Retry one failed, cancelled, or lost job of the configured tenant (POST /jobs/:jobId/retry). Enqueues a new job with retry_of. There is no bulk retry over MCP.',
    mode: 'data',
    scope: 'write',
    operation: 'jobs.retry',
    experimental: false,
    transports: ALL_TRANSPORTS,
    annotations: WRITE,
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', minLength: 1, maxLength: 256 },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_hls_info',
    title: 'Read HLS package metadata',
    description:
      "[Experimental] Read the HLS package metadata (renditions, segment length, bytes) of one of the configured tenant's video files. Returns no URLs. Excluded from the 1.0 semver stability promise. Read-only: there is no MCP tool that encodes HLS.",
    mode: 'data',
    scope: 'read',
    operation: 'file.read',
    experimental: true,
    transports: ALL_TRANSPORTS,
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', minLength: 1, maxLength: 256 },
      },
      required: ['fileId'],
      additionalProperties: false,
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
 * are not served on that transport. Identity does not change the list: without
 * one, `data` tools stay listed and answer `MCP_IDENTITY_REQUIRED` (D5).
 */
export function toolSpecs(filter: {
  mode?: McpToolMode;
  scopes?: readonly McpScope[];
  transport?: McpTransportKind;
}): McpToolSpec[] {
  return MCP_TOOL_SPECS.filter((spec) => {
    if (filter.mode && spec.mode !== filter.mode) return false;
    if (filter.transport && !spec.transports.includes(filter.transport))
      return false;
    if (spec.mode === 'data')
      return spec.scope !== null && (filter.scopes ?? []).includes(spec.scope);
    return true;
  });
}
