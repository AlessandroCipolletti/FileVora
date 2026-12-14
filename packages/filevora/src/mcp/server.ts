import { format } from 'node:util';
import type {
  CallToolResult,
  JsonSchemaType,
  ServerContext,
} from '@modelcontextprotocol/server';
import { FILEVORA_VERSION } from '../version.js';
import {
  type JsonSchemaObject,
  listedDescription,
  MCP_SERVER_NAME,
  type McpToolSpec,
} from './catalog.js';
import { callMcpTool, errorResult, selectTools } from './registry.js';
import {
  listResources,
  readResource,
  resourceErrorPayload,
  selectResources,
} from './resources.js';
import type { McpSdk } from './sdk.js';
import type {
  McpCallContext,
  McpProgress,
  McpRuntime,
  McpToolHandler,
  McpToolResult,
} from './types.js';
import { assertSupportedSchema, validateMcpArguments } from './validate.js';

type SdkServerModule = McpSdk['server'];
type SdkMcpServer = InstanceType<SdkServerModule['McpServer']>;
type SdkToolContext = Parameters<
  Parameters<SdkMcpServer['registerTool']>[2]
>[1];
type WrappedSchema = ReturnType<SdkServerModule['fromJsonSchema']>;

/** Wrapped schemas, memoised per catalog schema object (the HTTP factory builds a server per request). */
const wrappedInputs = new WeakMap<JsonSchemaObject, WrappedSchema>();
const wrappedOutputs = new WeakMap<JsonSchemaObject, WrappedSchema>();

/**
 * An input schema validated by Filevora's own validator (`validate.ts`)
 * through the SDK's `fromJsonSchema(schema, validator)` hook, so the SDK path
 * rejects a removed `tenantId`/`ownerId`/`env` argument with the same hinted
 * text as the registry, never with a generic schema error.
 */
function wrapInput(sdk: McpSdk, schema: JsonSchemaObject): WrappedSchema {
  let value = wrappedInputs.get(schema);
  if (!value) {
    // Refuse at registration a keyword the validator would not enforce.
    assertSupportedSchema(schema);
    value = sdk.server.fromJsonSchema(schema as JsonSchemaType, {
      getValidator:
        <T>() =>
        (input: unknown) => {
          const problem = validateMcpArguments(schema, input);
          return problem === null
            ? {
                valid: true as const,
                data: input as T,
                errorMessage: undefined,
              }
            : { valid: false as const, data: undefined, errorMessage: problem };
        },
    });
    wrappedInputs.set(schema, value);
  }
  return value;
}

/** An output schema validated by the SDK's default (AJV) validator. */
function wrapOutput(sdk: McpSdk, schema: JsonSchemaObject): WrappedSchema {
  let value = wrappedOutputs.get(schema);
  if (!value) {
    value = sdk.server.fromJsonSchema(schema as JsonSchemaType);
    wrappedOutputs.set(schema, value);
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

/** Results of the 2026-07-28 revision are cacheable only by the requesting client, never shared. */
const PRIVATE_NO_CACHE = { ttlMs: 0, cacheScope: 'private' } as const;

/**
 * Registers the resources `selectResources(runtime)` grants (ADR 0038, D11).
 * Static resources and the file templates use the SDK's `registerResource`
 * (the SDK matches URIs and serves `resources/templates/list`). The SDK's own
 * `resources/list` handler neither passes the request cursor to a template's
 * `list` callback nor returns `nextCursor`, so the templates register without
 * a `list` callback and `resources/list` is replaced with a low-level handler
 * that pages the tenant's files (`listResources`). `resources/read` is
 * replaced too, with the same `readResource` matcher the test shim uses: the
 * SDK's own handler echoes an unmatched (or unparsable) URI verbatim in its
 * error, while `readResource` answers every unreadable URI with one
 * resource-not-found error carrying a sanitized, length-capped copy of it.
 * The registrations stay for `resources/templates/list` and the capability.
 * Failures become JSON-RPC errors (`resourceErrorPayload`): resource-not-found
 * is the SDK's `ResourceNotFoundError`.
 */
function registerResources(
  sdk: McpSdk,
  server: SdkMcpServer,
  runtime: McpRuntime,
): void {
  const protocolError = (error: unknown): Error => {
    const payload = resourceErrorPayload(error, runtime);
    return payload.notFound
      ? new sdk.server.ResourceNotFoundError(
          String(payload.data!.uri),
          payload.message,
        )
      : new sdk.server.ProtocolError(
          payload.code,
          payload.message,
          payload.data,
        );
  };
  const callContext = (ctx: ServerContext): McpCallContext => ({
    runtime,
    signal: ctx.mcpReq.signal,
  });
  const read = async (uri: unknown, ctx: ServerContext) => {
    try {
      return await readResource(
        typeof uri === 'string' ? uri : '',
        callContext(ctx),
      );
    } catch (error) {
      throw protocolError(error);
    }
  };
  for (const spec of selectResources(runtime)) {
    const metadata = {
      title: spec.title,
      description: spec.description,
      mimeType: spec.mimeType,
    };
    if (spec.kind === 'static') {
      server.registerResource(spec.name, spec.uri, metadata, (uri, ctx) =>
        read(uri.href, ctx),
      );
      continue;
    }
    server.registerResource(
      spec.name,
      new sdk.server.ResourceTemplate(spec.uri, { list: undefined }),
      metadata,
      (uri, _variables, ctx) => read(uri.href, ctx),
    );
  }
  // Registered after the `registerResource` calls, so these replace the
  // handlers the SDK installed (only `McpServer` asserts, once, on install).
  server.server.setRequestHandler('resources/read', (request, ctx) =>
    read(request.params.uri, ctx),
  );
  server.server.setRequestHandler('resources/list', async (request, ctx) => {
    try {
      return await listResources(callContext(ctx), request.params?.cursor);
    } catch (error) {
      throw protocolError(error);
    }
  });
}

export interface BuildMcpServerOptions {
  /** @internal tests only: extra tools registered after the catalog ones. */
  extraTools?: Array<{ spec: McpToolSpec; handler: McpToolHandler }>;
}

/**
 * One `McpServer` with the tools `selectTools(runtime)` and the resources
 * `selectResources(runtime)` grant. Used as the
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
      capabilities: { tools: {}, resources: {} },
      cacheHints: {
        'resources/list': PRIVATE_NO_CACHE,
        'resources/templates/list': PRIVATE_NO_CACHE,
        'resources/read': PRIVATE_NO_CACHE,
      },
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
        description: listedDescription(spec, runtime.identity !== null),
        inputSchema: wrapInput(sdk, spec.inputSchema),
        ...(spec.outputSchema
          ? { outputSchema: wrapOutput(sdk, spec.outputSchema) }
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
  registerResources(sdk, server, runtime);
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
