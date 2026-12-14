import { format } from 'node:util';
import type {
  CallToolResult,
  JsonSchemaType,
} from '@modelcontextprotocol/server';
import { FILEVORA_VERSION } from '../version.js';
import {
  type JsonSchemaObject,
  MCP_SERVER_NAME,
  type McpToolSpec,
} from './catalog.js';
import { callMcpTool, errorResult, selectTools } from './registry.js';
import type { McpSdk } from './sdk.js';
import type {
  McpCallContext,
  McpProgress,
  McpRuntime,
  McpToolHandler,
  McpToolResult,
} from './types.js';

type SdkServerModule = McpSdk['server'];
type SdkMcpServer = InstanceType<SdkServerModule['McpServer']>;
type SdkToolContext = Parameters<
  Parameters<SdkMcpServer['registerTool']>[2]
>[1];
type WrappedSchema = ReturnType<SdkServerModule['fromJsonSchema']>;

/** Wrapped schemas, memoised per catalog schema object (the HTTP factory builds a server per request). */
const wrapped = new WeakMap<JsonSchemaObject, WrappedSchema>();

function wrap(sdk: McpSdk, schema: JsonSchemaObject): WrappedSchema {
  let value = wrapped.get(schema);
  if (!value) {
    value = sdk.server.fromJsonSchema(schema as JsonSchemaType);
    wrapped.set(schema, value);
  }
  return value;
}

/**
 * Progress sender for one call: a no-op unless the client sent a progress
 * token; drops any update whose `progress` does not increase (spec: MUST
 * increase).
 */
function progressNotifier(
  ctx: SdkToolContext,
): McpCallContext['progress'] | undefined {
  const token = ctx.mcpReq._meta?.progressToken;
  if (token === undefined) return undefined;
  let last = -Infinity;
  return async (update: McpProgress) => {
    if (!(update.progress > last)) return;
    last = update.progress;
    await ctx.mcpReq.notify({
      method: 'notifications/progress',
      params: {
        progressToken: token,
        progress: update.progress,
        ...(update.total !== undefined ? { total: update.total } : {}),
        ...(update.message !== undefined ? { message: update.message } : {}),
      },
    });
  };
}

export interface BuildMcpServerOptions {
  /** @internal tests only: extra tools registered after the catalog ones. */
  extraTools?: Array<{ spec: McpToolSpec; handler: McpToolHandler }>;
}

/**
 * One `McpServer` with the tools `selectTools(runtime)` grants. Used as the
 * factory of `serveStdio` (and, from step 05, of `createMcpHandler`). SDK
 * OpenTelemetry stays off; SDK diagnostics go to `runtime.stderr`.
 */
export function buildMcpServer(
  sdk: McpSdk,
  runtime: McpRuntime,
  options: BuildMcpServerOptions = {},
): SdkMcpServer {
  const server = new sdk.server.McpServer(
    { name: MCP_SERVER_NAME, version: FILEVORA_VERSION },
    {
      capabilities: { tools: {} },
      // The default logger is `console`, whose `debug` writes to stdout and
      // would corrupt the stdio stream.
      logger: {
        warn: (...args: unknown[]) => runtime.stderr(`${format(...args)}\n`),
      },
    },
  );
  const register = (
    spec: McpToolSpec,
    run: (
      args: Record<string, unknown>,
      ctx: McpCallContext,
    ) => Promise<McpToolResult>,
  ): void => {
    server.registerTool(
      spec.name,
      {
        title: spec.title,
        description: spec.description,
        inputSchema: wrap(sdk, spec.inputSchema),
        ...(spec.outputSchema
          ? { outputSchema: wrap(sdk, spec.outputSchema) }
          : {}),
        annotations: { title: spec.title, ...spec.annotations },
      },
      async (args: unknown, ctx: SdkToolContext): Promise<CallToolResult> => {
        const progress = progressNotifier(ctx);
        const result: CallToolResult = await run(
          args && typeof args === 'object'
            ? (args as Record<string, unknown>)
            : {},
          {
            runtime,
            signal: ctx.mcpReq.signal,
            ...(progress ? { progress } : {}),
          },
        );
        return result;
      },
    );
  };
  for (const spec of selectTools(runtime)) {
    register(spec, (args, ctx) => callMcpTool(spec.name, args, ctx));
  }
  for (const extra of options.extraTools ?? []) {
    register(extra.spec, async (args, ctx) => {
      try {
        return await extra.handler(args, ctx);
      } catch (error) {
        return errorResult(error);
      }
    });
  }
  return server;
}
