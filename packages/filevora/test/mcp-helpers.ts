import path from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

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
