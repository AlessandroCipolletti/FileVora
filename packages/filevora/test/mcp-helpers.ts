import path from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { loadSupportedMcpSdk } from '../dist/mcp/sdk.js';
import { buildMcpServer } from '../dist/mcp/server.js';
import type { McpRuntime } from '../dist/mcp/types.js';

/**
 * Shared MCP test helpers (1.6.0). Every spawned server is owned by the
 * returned handle: call `close()` in `finally` so no child outlives its test.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(here, '..');
export const FILEVORA_BIN = path.join(PACKAGE_ROOT, 'bin', 'filevora.js');

type ClientOptions = ConstructorParameters<typeof Client>[1];

export interface McpStdioHandle {
  client: Client;
  transport: StdioClientTransport;
  /** Everything the child wrote to stderr so far. */
  stderr(): string;
  /** Closes the client and transport; SIGKILLs the child if it is still alive. */
  close(): Promise<void>;
}

/**
 * Spawns `node <script> ...args` (default: `bin/filevora.js mcp`) through the
 * official `StdioClientTransport` and connects an official `Client`.
 */
export async function spawnMcpStdio(
  options: {
    args?: string[];
    env?: NodeJS.ProcessEnv;
    script?: string;
    clientOptions?: ClientOptions;
  } = {},
): Promise<McpStdioHandle> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env ?? process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  const scriptArgs = options.script
    ? [options.script, ...(options.args ?? [])]
    : [FILEVORA_BIN, 'mcp', ...(options.args ?? [])];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: scriptArgs,
    env,
    stderr: 'pipe',
    cwd: PACKAGE_ROOT,
  });
  let stderr = '';
  (transport.stderr as Readable | null)?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const client = new Client(
    { name: 'filevora-test', version: '0' },
    options.clientOptions,
  );
  const close = async (): Promise<void> => {
    const pid = transport.pid;
    try {
      await client.close();
    } catch {
      // Already closed.
    }
    try {
      await transport.close();
    } catch {
      // Already closed.
    }
    if (pid !== null && isAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Exited between the check and the kill.
      }
    }
  };
  try {
    await client.connect(transport);
  } catch (error) {
    await close();
    throw new Error(
      `MCP connect failed: ${error instanceof Error ? error.message : String(error)}\nstderr: ${stderr}`,
      { cause: error },
    );
  }
  return { client, transport, stderr: () => stderr, close };
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * `process.env` without any Filevora setting (`FILEVORA_*`, `REDIS_URL`), plus
 * `extra`: a child server then sees only the configuration a test chooses.
 */
export function serverEnv(
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('FILEVORA_') || key === 'REDIS_URL') continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

/**
 * Server environment for a child `filevora mcp` that uses a
 * `startLocalStack(dir)` stack: its SQLite file, S3 emulator, and Redis.
 */
export function stackEnv(
  dir: string,
  emulatorUrl: string,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  return serverEnv({
    FILEVORA_ENV: 'test',
    FILEVORA_DATABASE_URL: `sqlite://${path.join(dir, 'meta.sqlite')}`,
    REDIS_URL: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
    FILEVORA_S3_ENDPOINT: emulatorUrl,
    FILEVORA_S3_BUCKET: 'filevora-test',
    FILEVORA_S3_REGION: 'us-east-1',
    FILEVORA_S3_ACCESS_KEY_ID: 'test',
    FILEVORA_S3_SECRET_ACCESS_KEY: 'test-secret-value',
    FILEVORA_S3_FORCE_PATH_STYLE: 'true',
    FILEVORA_SIGNING_SECRET: 'test-signing-secret-value',
    FILEVORA_PROCESSING_MODE: 'sync',
    FILEVORA_WORKER_AUTOSPAWN: 'false',
    ...extra,
  });
}

/** The first text block of a tool result. */
export function firstText(result: { content: unknown }): string {
  return (result.content as Array<{ text?: string }>)[0]?.text ?? '';
}

function sdkOrThrow() {
  const loaded = loadSupportedMcpSdk();
  if ('problem' in loaded) throw new Error(loaded.problem);
  return loaded.sdk;
}

/**
 * The real `buildMcpServer` for `runtime`, connected to an official `Client`
 * over the SDK's in-memory transport pair: the SDK path (input validation,
 * output-schema validation, annotations) without a child process. The caller
 * closes it; the runtime's `files` stays the caller's.
 */
export async function connectInProcess(
  runtime: McpRuntime,
): Promise<{ client: Client; close(): Promise<void> }> {
  const sdk = sdkOrThrow();
  const server = buildMcpServer(sdk, runtime);
  const [clientSide, serverSide] =
    sdk.server.InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'filevora-test', version: '0' });
  await client.connect(clientSide as Parameters<Client['connect']>[0]);
  return {
    client,
    close: async () => {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    },
  };
}

/**
 * Validates `value` against a JSON Schema with the SDK's own validator (the
 * one that checks `structuredContent` server-side). Returns the issue
 * messages; empty when valid.
 */
export async function schemaIssues(
  schema: Record<string, unknown>,
  value: unknown,
): Promise<string[]> {
  const sdk = sdkOrThrow();
  const wrapped = sdk.server.fromJsonSchema(
    schema as Parameters<typeof sdk.server.fromJsonSchema>[0],
  );
  const verdict = await wrapped['~standard'].validate(value);
  return 'issues' in verdict && verdict.issues
    ? verdict.issues.map((issue) => issue.message)
    : [];
}

/**
 * An official `Client` talking to an MCP HTTP handler in process: the
 * transport's `fetch` calls `handler` directly (no socket), with a bearer
 * `token` for the handler's `authenticate`. The caller closes it.
 */
export async function connectHttpHandler(
  handler: (request: Request) => Promise<Response>,
  token: string,
): Promise<{ client: Client; close(): Promise<void> }> {
  const transport = new StreamableHTTPClientTransport(
    new URL('http://localhost/mcp'),
    {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: (url, init) => handler(new Request(url, init)),
    },
  );
  const client = new Client({ name: 'filevora-http-test', version: '0' });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close().catch(() => undefined);
    },
  };
}
