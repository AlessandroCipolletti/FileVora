import { resolveConfig } from '../config/load.js';
import { runDoctor } from '../diagnostics/doctor.js';
import { fail, isFileSdkError } from '../errors/error.js';
import { readManifest } from '../manifest/index.js';
import {
  descriptionsEnabled,
  parseListQuery,
  type ListQueryInput,
} from '../server/list-query.js';
import { FileService } from '../server/service.js';
import type { SemanticSearchFilesInput } from '../types/index.js';

interface RpcRequest {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

const tools = [
  {
    name: 'manifest_lookup',
    description:
      'Read the Filevora capability manifest, or one catalog section.',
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
    description: 'Validate Filevora configuration. Pass env as a string map.',
    inputSchema: {
      type: 'object',
      properties: { env: { type: 'object' } },
    },
  },
  {
    name: 'doctor',
    description: 'Run filevora doctor and return the check report.',
    inputSchema: { type: 'object', properties: { env: { type: 'object' } } },
  },
  {
    name: 'list_files',
    description:
      'Validate GET /files filters and return the query to send. Does not open the database. Tag filters do not need a Gemini key. q, descriptionStatus, and hasDescription need FILEVORA_GEMINI_API_KEY. favorited is per principal. Use trashed=only to list trash, trashed=include to include trashed with live files (default exclude). MCP does not expose trash, restore, purge, or empty-trash mutations.',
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
    description:
      '[Experimental] Semantic search over described files in natural language, any language. Excluded from the 1.0 semver stability promise. Runs the search live against FILEVORA_DATABASE_URL with FILEVORA_GEMINI_API_KEY from this process env (or env). Returns { items: [{ score, file }], nextCursor, meta }. Use list_files for exact tag, date, or text filters.',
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
    description:
      'Say whether Gemini file descriptions can run for this env, and the POST /files/:fileId/describe contract. Does not call Gemini or upload a file.',
    inputSchema: {
      type: 'object',
      properties: { env: { type: 'object' } },
    },
  },
  {
    name: 'get_usage',
    description:
      'Read tenant storage usage and quota (GET /usage / files.getUsage). Requires tenantId. Optional ownerId narrows to one owner; fresh=true bypasses the Redis usage cache. Quota enforcement never uses the cache.',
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
    description:
      'List durable processing jobs for a tenant (GET /jobs / files.listJobs). Never returns payloads or secrets. Optional state, type, fileId filters.',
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
    description:
      'Get one job by id for a tenant (GET /jobs/:jobId). Returns a redacted JobSummary; never includes webhook secrets or signed URLs.',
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
    description:
      'Poll the durable event log for a tenant (GET /events / files.listEvents). Payloads never include signed URLs. Optional after cursor, types, fileId.',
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
    description:
      'Retry one failed/cancelled/lost job for a tenant (POST /jobs/:jobId/retry). Enqueues a new job with retry_of. Never use for bulk or cross-tenant retries.',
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
    description:
      "[Experimental] Read a video file's HLS package metadata (renditions, segment length, bytes). Requires tenantId and fileId. Returns no URLs. Excluded from the 1.0 semver stability promise. Read-only: there is no MCP tool that encodes HLS.",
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

export async function handleMcpMessage(
  message: RpcRequest,
): Promise<Record<string, unknown> | null> {
  if (!message.method || message.method.startsWith('notifications/'))
    return null;
  const id = message.id ?? null;
  if (message.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'filevora', version: '0.1.0' },
      },
    };
  }
  if (message.method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools } };
  }
  if (message.method === 'tools/call') {
    const name = String(message.params?.name ?? '');
    const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
    try {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: await runTool(name, args) }],
        },
      };
    } catch (error) {
      const text = isFileSdkError(error)
        ? `${error.code}: ${error.message}`
        : error instanceof Error
          ? error.message
          : 'Tool failed.';
      return {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text }], isError: true },
      };
    }
  }
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Unknown method ${message.method}` },
  };
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  if (name === 'manifest_lookup') {
    const manifest = readManifest();
    const section = typeof args.section === 'string' ? args.section : '';
    if (!section) return JSON.stringify(manifest);
    const value = section.split('.').reduce<unknown>((current, key) => {
      if (!current || typeof current !== 'object') return undefined;
      return (current as Record<string, unknown>)[key];
    }, manifest);
    return JSON.stringify(value ?? null);
  }
  const env = isStringRecord(args.env) ? args.env : {};
  if (name === 'validate_config') {
    return JSON.stringify({ ok: true, config: resolveConfig({}, env) });
  }
  if (name === 'doctor') {
    return JSON.stringify(await runDoctor({}, env));
  }
  if (name === 'list_files') {
    const config = resolveConfig({}, env);
    const query = isQueryRecord(args.query) ? args.query : {};
    const parsed = parseListQuery(query, config);
    return JSON.stringify({
      endpoint: 'GET /files',
      descriptions: descriptionsEnabled(config),
      query: parsed,
      trash:
        'Read trash with trashed=only or trashed=include. MCP never exposes purge or empty-trash tools.',
      examples: [
        'GET /files?type=video&tags=joyful&tagCategory=emotion&createdFrom=2026-10-01&createdTo=2026-10-31',
        'GET /files?type=audio&tagsAll=kind:speech&tagsAll=language:italian',
        'GET /files?trashed=only&sort=trashedAt&order=desc',
      ],
    });
  }
  if (name === 'semantic_search_files') {
    const tenantId = typeof args.tenantId === 'string' ? args.tenantId : '';
    if (!tenantId) {
      throw fail('SEMANTIC_SEARCH_QUERY_INVALID', {
        message: 'tenantId is required: the tenant whose assets are searched.',
      });
    }
    const input: Record<string, unknown> = { ...args };
    delete input.env;
    delete input.tenantId;
    const files = new FileService(
      resolveConfig({}, { ...process.env, ...env }),
    );
    try {
      const page = await files.semanticSearch(
        input as unknown as SemanticSearchFilesInput,
        {
          principal: { id: 'mcp', tenantId },
        },
      );
      return JSON.stringify(page);
    } finally {
      await files.close();
    }
  }
  if (name === 'describe_file') {
    try {
      const config = resolveConfig({}, env);
      return JSON.stringify({
        ready: Boolean(config.descriptions.apiKey),
        model: config.descriptions.model,
        describeAssets: config.descriptions.enabled,
        endpoint: 'POST /files/:fileId/describe',
        privacy:
          'When a description runs, a smaller copy of the asset is sent to Google Gemini.',
      });
    } catch (error) {
      const text = isFileSdkError(error)
        ? `${error.code}: ${error.message}`
        : 'DESCRIPTION_NOT_CONFIGURED';
      return JSON.stringify({ ready: false, error: text });
    }
  }
  if (name === 'get_usage') {
    const tenantId = typeof args.tenantId === 'string' ? args.tenantId : '';
    if (!tenantId) {
      throw fail('INVALID_CONFIG', {
        message: 'tenantId is required: the tenant whose usage is reported.',
      });
    }
    const ownerId = typeof args.ownerId === 'string' ? args.ownerId : undefined;
    const fresh = args.fresh === true;
    const files = new FileService(
      resolveConfig({}, { ...process.env, ...env }),
    );
    try {
      return JSON.stringify(
        await files.getUsage(
          { principal: { id: 'mcp', tenantId } },
          {
            ...(ownerId ? { ownerId } : {}),
            ...(fresh ? { fresh: true } : {}),
          },
        ),
      );
    } finally {
      await files.close();
    }
  }
  if (name === 'list_jobs') {
    const tenantId = typeof args.tenantId === 'string' ? args.tenantId : '';
    if (!tenantId)
      throw fail('INVALID_CONFIG', { message: 'tenantId is required.' });
    const files = new FileService(
      resolveConfig({}, { ...process.env, ...env }),
    );
    try {
      return JSON.stringify(
        await files.listJobs(
          { principal: { id: 'mcp', tenantId } },
          {
            ...(typeof args.state === 'string'
              ? { state: args.state as never }
              : {}),
            ...(typeof args.type === 'string' ? { type: args.type } : {}),
            ...(typeof args.fileId === 'string' ? { fileId: args.fileId } : {}),
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
            ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
          },
        ),
      );
    } finally {
      await files.close();
    }
  }
  if (name === 'get_job') {
    const tenantId = typeof args.tenantId === 'string' ? args.tenantId : '';
    const jobId = typeof args.jobId === 'string' ? args.jobId : '';
    if (!tenantId || !jobId) {
      throw fail('INVALID_CONFIG', {
        message: 'tenantId and jobId are required.',
      });
    }
    const files = new FileService(
      resolveConfig({}, { ...process.env, ...env }),
    );
    try {
      return JSON.stringify(
        await files.getJob(jobId, { principal: { id: 'mcp', tenantId } }),
      );
    } finally {
      await files.close();
    }
  }
  if (name === 'list_events') {
    const tenantId = typeof args.tenantId === 'string' ? args.tenantId : '';
    if (!tenantId)
      throw fail('INVALID_CONFIG', { message: 'tenantId is required.' });
    const typesRaw = typeof args.types === 'string' ? args.types : undefined;
    const files = new FileService(
      resolveConfig({}, { ...process.env, ...env }),
    );
    try {
      return JSON.stringify(
        await files.listEvents(
          { principal: { id: 'mcp', tenantId } },
          {
            ...(typeof args.after === 'string' ? { after: args.after } : {}),
            ...(typesRaw
              ? {
                  types: typesRaw
                    .split(',')
                    .map((t) => t.trim())
                    .filter(Boolean),
                }
              : {}),
            ...(typeof args.fileId === 'string' ? { fileId: args.fileId } : {}),
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          },
        ),
      );
    } finally {
      await files.close();
    }
  }
  if (name === 'retry_job') {
    const tenantId = typeof args.tenantId === 'string' ? args.tenantId : '';
    const jobId = typeof args.jobId === 'string' ? args.jobId : '';
    if (!tenantId || !jobId) {
      throw fail('INVALID_CONFIG', {
        message: 'tenantId and jobId are required.',
      });
    }
    const files = new FileService(
      resolveConfig({}, { ...process.env, ...env }),
    );
    try {
      return JSON.stringify(
        await files.retryJob(jobId, { principal: { id: 'mcp', tenantId } }),
      );
    } finally {
      await files.close();
    }
  }
  if (name === 'get_hls_info') {
    const tenantId = typeof args.tenantId === 'string' ? args.tenantId : '';
    const fileId = typeof args.fileId === 'string' ? args.fileId : '';
    if (!tenantId || !fileId) {
      throw fail('INVALID_CONFIG', {
        message: 'tenantId and fileId are required.',
      });
    }
    const files = new FileService(
      resolveConfig({}, { ...process.env, ...env }),
    );
    try {
      return JSON.stringify(
        await files.getHlsInfo(fileId, { principal: { id: 'mcp', tenantId } }),
      );
    } finally {
      await files.close();
    }
  }
  throw new Error(`Unknown tool ${name}.`);
}

function isQueryRecord(value: unknown): value is ListQueryInput {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value).every((item) => typeof item === 'string');
}

/** Speak MCP over stdin/stdout using Content-Length frames. No extra dependency. */
export async function serveMcp(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  for (const message of readFrames(text)) {
    const response = await handleMcpMessage(message);
    if (response) writeFrame(response);
  }
}

function readFrames(text: string): RpcRequest[] {
  const messages: RpcRequest[] = [];
  let rest = text;
  while (rest.length > 0) {
    const headerEnd = rest.indexOf('\r\n\r\n');
    if (headerEnd === -1) {
      const trimmed = rest.trim();
      if (trimmed) messages.push(JSON.parse(trimmed) as RpcRequest);
      break;
    }
    const header = rest.slice(0, headerEnd);
    const length = Number(/Content-Length:\s*(\d+)/i.exec(header)?.[1] ?? 0);
    const start = headerEnd + 4;
    messages.push(JSON.parse(rest.slice(start, start + length)) as RpcRequest);
    rest = rest.slice(start + length);
  }
  return messages;
}

function writeFrame(message: Record<string, unknown>): void {
  const body = JSON.stringify(message);
  process.stdout.write(
    `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}
