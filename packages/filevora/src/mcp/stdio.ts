import { Console } from 'node:console';
import { resolveConfig, type ResolvedConfig } from '../config/load.js';
import type { FilesOptions } from '../config/schema.js';
import { FILEVORA_VERSION } from '../version.js';
import {
  MCP_PROTOCOL_VERSIONS,
  MCP_SERVER_NAME,
  type McpScope,
} from './catalog.js';
import type { McpIdentity } from './identity.js';
import {
  callMcpTool,
  errorResult,
  selectTools,
  UnknownMcpToolError,
} from './registry.js';
import { loadSupportedMcpSdk } from './sdk.js';
import { buildMcpServer } from './server.js';
import type { McpRuntime } from './types.js';

/**
 * `filevora mcp`: MCP over stdio on the official SDK (ADR 0038, D2). Newline-
 * delimited JSON-RPC, served while stdin stays open, both protocol eras
 * (`serveStdio` with `legacy: 'serve'`), concurrent calls, cancellation.
 * Nothing but the SDK transport writes to stdout.
 */

export interface ServeMcpOptions {
  env?: NodeJS.ProcessEnv;
  /** Diagnostics sink (default: `process.stderr`). */
  stderr?: (line: string) => void;
  /**
   * Identity, scopes, and the `mcp.*` overlay from the CLI flags
   * (`resolveMcpSetup`). Default: no identity, scope `read`.
   */
  setup?: {
    overlay: FilesOptions;
    identity: McpIdentity | null;
    scopes: readonly McpScope[];
  };
}

function writeStderr(line: string): void {
  process.stderr.write(line);
}

/** `console` methods that print to stdout. */
const STDOUT_CONSOLE_METHODS = [
  'log',
  'info',
  'debug',
  'dir',
  'dirxml',
  'table',
  'group',
  'groupCollapsed',
  'count',
  'countReset',
  'time',
  'timeEnd',
  'timeLog',
] as const;

/**
 * Sends every stdout-printing `console` method to stderr while the server
 * runs, so a dependency (database driver, cloud SDK, host hook) that logs with
 * `console.log` cannot corrupt the JSON-RPC stream. Returns the restore
 * function.
 */
function guardConsole(): () => void {
  const target = console as unknown as Record<string, unknown>;
  const redirected = new Console({
    stdout: process.stderr,
    stderr: process.stderr,
  }) as unknown as Record<string, (...args: unknown[]) => void>;
  const saved = STDOUT_CONSOLE_METHODS.map(
    (name) => [name, target[name]] as const,
  );
  for (const name of STDOUT_CONSOLE_METHODS) {
    target[name] = redirected[name]!.bind(redirected);
  }
  return () => {
    for (const [name, method] of saved) target[name] = method;
  };
}

/** Serves MCP on stdin/stdout until stdin closes. Resolves with the exit code. */
export async function serveMcp(options: ServeMcpOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const stderr = options.stderr ?? writeStderr;
  const loaded = loadSupportedMcpSdk();
  if ('problem' in loaded) {
    stderr(`${loaded.problem}\n`);
    return 1;
  }
  const { sdk } = loaded;
  const setup = options.setup ?? {
    overlay: {},
    identity: null,
    scopes: ['read'],
  };
  let config: ResolvedConfig | null = null;
  try {
    config = resolveConfig(setup.overlay, env);
  } catch {
    // Diagnostic tools still work with a broken config.
  }
  const runtime: McpRuntime = {
    transport: 'stdio',
    config,
    identity: setup.identity,
    scopes: setup.scopes,
    stderr,
  };
  const restoreConsole = guardConsole();
  const wire = new sdk.stdio.StdioServerTransport();
  const handle = sdk.stdio.serveStdio(() => buildMcpServer(sdk, runtime), {
    legacy: 'serve',
    transport: wire,
    onerror: (error) => stderr(`filevora mcp: ${error.message}\n`),
  });
  // `serveStdio` installs its own `onclose` synchronously; chain onto it to
  // learn when the connection ends (stdin EOF or `handle.close()`).
  const closed = new Promise<void>((resolve) => {
    const inner = wire.onclose;
    wire.onclose = () => {
      inner?.();
      resolve();
    };
  });
  const stop = (): void => {
    void handle.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await closed;
    await handle.close();
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await runtime.files?.close().catch(() => undefined);
    restoreConsole();
  }
  return 0;
}

interface RpcRequest {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

/**
 * @internal Test shim: answers one JSON-RPC message through the same registry
 * as the SDK path, without a transport and without the SDK.
 */
export async function handleMcpMessage(
  message: RpcRequest,
  options: { runtime?: Partial<McpRuntime> } = {},
): Promise<Record<string, unknown> | null> {
  if (!message.method || message.method.startsWith('notifications/'))
    return null;
  const id = message.id ?? null;
  const runtime: McpRuntime = {
    transport: 'stdio',
    config: null,
    identity: null,
    scopes: [],
    stderr: writeStderr,
    ...options.runtime,
  };
  if (message.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSIONS.legacy[0],
        capabilities: { tools: {} },
        serverInfo: { name: MCP_SERVER_NAME, version: FILEVORA_VERSION },
      },
    };
  }
  if (message.method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }
  if (message.method === 'tools/list') {
    const tools = selectTools(runtime).map((spec) => ({
      name: spec.name,
      title: spec.title,
      description: spec.description,
      inputSchema: spec.inputSchema,
      annotations: spec.annotations,
    }));
    return { jsonrpc: '2.0', id, result: { tools } };
  }
  if (message.method === 'tools/call') {
    const name = String(message.params?.name ?? '');
    const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
    let result;
    try {
      result = await callMcpTool(name, args, {
        runtime,
        signal: new AbortController().signal,
      });
    } catch (error) {
      if (!(error instanceof UnknownMcpToolError)) throw error;
      // 1.5.0 answered an unknown tool with an `isError` result.
      result = errorResult(error);
    }
    return { jsonrpc: '2.0', id, result };
  }
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Unknown method ${message.method}` },
  };
}
