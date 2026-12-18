import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { handleNodeRequest } from '../dist/http/index.js';
import { toolSpecs } from '../dist/mcp/catalog.js';
import type { McpHandlerOptions } from '../dist/mcp/index.js';
import type { Files } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';

/**
 * 1.6.0 step 05: `createFilesMcpHandler` (`filevora/mcp`) — Streamable HTTP
 * in both protocol eras with the official client, identity only from the
 * host `authenticate` callback, Host/Origin checks, the body cap, the RFC
 * 9728 document, scopes, `authorize`/`policy`, the stdio-only tools, the
 * SDK-absent path, and the framework adapters. Needs `REDIS_URL`.
 */

const T = { timeout: 120_000 };
const TENANT_A = 'tenant-http-a-05';
const TENANT_B = 'tenant-http-b-05';
const MODERN = '2026-07-28';
const BEARER_A = 'token-alice';
const BEARER_B = 'token-bob';
const PRINCIPALS: Record<string, { id: string; tenantId: string }> = {
  [BEARER_A]: { id: 'alice', tenantId: TENANT_A },
  [BEARER_B]: { id: 'bob', tenantId: TENANT_B },
};

type ToolResult = {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

async function authenticate(request: Request) {
  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return PRINCIPALS[token] ?? null;
}

function baseOptions(
  files: Files,
  overrides: Partial<McpHandlerOptions> = {},
): McpHandlerOptions {
  return {
    files,
    authenticate,
    authorize: async () => true,
    policy: async () => ({}),
    ...overrides,
  };
}

interface Running {
  url: string;
  origin: string;
  close(): Promise<void>;
}

/** Serves `handler` on 127.0.0.1:0 through `handleNodeRequest` (or the given Node listener). */
async function serve(
  handler: (request: Request) => Promise<Response>,
  listener?: Parameters<typeof createServer>[1],
): Promise<Running> {
  const server: Server = createServer(
    listener ??
      ((req, res) => {
        handleNodeRequest(handler, req, res).catch(() => {
          if (!res.headersSent) res.statusCode = 500;
          res.end();
        });
      }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  return {
    url: `${origin}/mcp`,
    origin,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function connect(
  url: string,
  token: string | null,
  era: 'legacy' | 'modern',
): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    },
  });
  const client = new Client(
    { name: 'filevora-http-test', version: '0' },
    era === 'modern' ? { versionNegotiation: { mode: { pin: MODERN } } } : {},
  );
  await client.connect(transport);
  return client;
}

const RPC_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

/** A raw legacy JSON-RPC POST; parses a JSON or SSE answer. */
async function rpc(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
  init: { method?: string; rawBody?: string } = {},
): Promise<{
  status: number;
  headers: Headers;
  text: string;
  messages: Array<Record<string, unknown>>;
}> {
  const response = await fetch(url, {
    method: init.method ?? 'POST',
    headers: { ...RPC_HEADERS, ...headers },
    ...(init.method === 'GET' || init.method === 'DELETE'
      ? {}
      : { body: init.rawBody ?? JSON.stringify(body) }),
  });
  const text = await response.text();
  const messages: Array<Record<string, unknown>> = [];
  if ((response.headers.get('content-type') ?? '').includes('event-stream')) {
    for (const line of text.split('\n'))
      if (line.startsWith('data: ') && line.length > 6)
        messages.push(JSON.parse(line.slice(6)) as Record<string, unknown>);
  } else if (text.length > 0) {
    try {
      messages.push(JSON.parse(text) as Record<string, unknown>);
    } catch {
      // Not JSON.
    }
  }
  return { status: response.status, headers: response.headers, text, messages };
}

function toolsListBody(id = 1) {
  return { jsonrpc: '2.0', id, method: 'tools/list', params: {} };
}

function listedNames(messages: Array<Record<string, unknown>>): string[] {
  const result = messages.find((message) => 'result' in message)?.result as
    { tools: Array<{ name: string }> } | undefined;
  assert.ok(result, JSON.stringify(messages));
  return result.tools.map((tool) => tool.name);
}

const httpNames = (scopes: Array<'read' | 'write' | 'delivery'>) =>
  toolSpecs({ scopes, transport: 'http' }).map((spec) => spec.name);

async function withStack<T>(
  fn: (files: Files, dir: string) => Promise<T>,
  overrides: Parameters<typeof startLocalStack>[1] = {},
): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-http-'));
  const stack = await startLocalStack(dir, overrides);
  try {
    return await fn(stack.files, dir);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function seed(files: Files): Promise<{ a: string; b: string }> {
  const a = await files.createTextFile(
    { text: 'alpha', name: 'alpha.txt' },
    { principal: PRINCIPALS[BEARER_A]! },
  );
  const b = await files.createTextFile(
    { text: 'bravo', name: 'bravo.txt' },
    { principal: PRINCIPALS[BEARER_B]! },
  );
  return { a: a.id, b: b.id };
}

async function listFileIds(client: Client): Promise<string[]> {
  const result = (await client.callTool({
    name: 'list_files',
    arguments: {},
  })) as ToolResult;
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return (result.structuredContent!.items as Array<{ id: string }>).map(
    (item) => item.id,
  );
}

export {
  BEARER_A,
  BEARER_B,
  MODERN,
  PRINCIPALS,
  RPC_HEADERS,
  T,
  TENANT_A,
  TENANT_B,
  authenticate,
  baseOptions,
  connect,
  httpNames,
  listFileIds,
  listedNames,
  rpc,
  seed,
  serve,
  toolsListBody,
  withStack,
};
export type { Running, ToolResult };
