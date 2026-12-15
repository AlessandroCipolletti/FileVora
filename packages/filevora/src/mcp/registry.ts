import { fail, isFileSdkError } from '../errors/error.js';
import { runWithEventOrigin } from '../events/origin.js';
import { redactSecrets, scrubDeep, secretValues } from '../redact.js';
import { FileService } from '../server/service.js';
import type { FileOperation, UploadPolicy } from '../types/index.js';
import { type McpToolSpec, toolSpecs } from './catalog.js';
import {
  acquireOrThrow,
  type McpCallOutcome,
  takeOrThrow,
  tracedMcpCall,
} from './guard.js';
import type { McpLease } from './limits.js';
import { bulkHandlers } from './tools/bulk.js';
import { deliveryHandlers } from './tools/delivery.js';
import { diagnosticHandlers } from './tools/diagnostics.js';
import { readHandlers } from './tools/read.js';
import { errorDetailsOf } from './tools/shared.js';
import { uploadLocalHandlers } from './tools/upload-local.js';
import { writeHandlers } from './tools/write.js';
import type {
  McpCallContext,
  McpDataContext,
  McpDataToolHandler,
  McpRuntime,
  McpToolHandler,
  McpToolResult,
} from './types.js';
import { invalidArgumentsMessage, validateMcpArguments } from './validate.js';

/**
 * SDK-free tool dispatcher (ADR 0038). The SDK adapter (`server.ts`) and the
 * test shim (`stdio.ts` `handleMcpMessage`) both call `callMcpTool`, so every
 * transport runs the same selection, validation, identity rule, `authorize`
 * hook, handlers, and error mapping.
 */

const DIAG_HANDLERS: Readonly<Record<string, McpToolHandler>> =
  diagnosticHandlers;
const DATA_HANDLERS: Readonly<Record<string, McpDataToolHandler>> = {
  ...readHandlers,
  ...writeHandlers,
  ...bulkHandlers,
  ...deliveryHandlers,
  ...uploadLocalHandlers,
};

/** Thrown by `callMcpTool` for a name the runtime does not serve. */
export class UnknownMcpToolError extends Error {
  readonly toolName: string;
  constructor(name: string) {
    super(`Unknown tool ${name}.`);
    this.name = 'UnknownMcpToolError';
    this.toolName = name;
  }
}

/**
 * The catalog entries this runtime registers (scopes and transport applied;
 * `upload_local_file` only on stdio with a resolved upload root).
 */
export function selectTools(runtime: McpRuntime): McpToolSpec[] {
  return toolSpecs({
    scopes: runtime.scopes,
    transport: runtime.transport,
    uploadRoot:
      runtime.transport === 'stdio' && runtime.uploadRoot !== undefined,
  });
}

/** Default stdio `authorize`: allow (the granted scopes already gate the tools). */
export function allowAll(): boolean {
  return true;
}

/**
 * Calls the runtime's `authorize` hook. A deny or a throw is `FORBIDDEN`
 * (fail closed) with the catalog's generic message: nothing about the
 * principal, tenant, or hook is echoed. `tool` is the catalog tool name, or
 * the resource name for a resource list/read (then `resource` is the
 * resource URI template).
 */
export async function authorizeOrThrow(
  runtime: McpRuntime,
  identity: McpDataContext['identity'],
  operation: FileOperation,
  tool: string,
  signal: AbortSignal,
  resource?: string,
): Promise<void> {
  let allowed: boolean;
  try {
    allowed =
      (await untilAborted(
        Promise.resolve(
          runtime.authorize({
            // A frozen copy: the hook cannot change the identity of the call.
            principal: Object.freeze({ ...identity.principal }),
            operation,
            file: null,
            via: 'mcp',
            tool,
            ...(resource !== undefined ? { resource } : {}),
          }),
        ),
        signal,
      )) === true;
  } catch (error) {
    if (isFileSdkError(error) && error.code === 'CANCELLED') throw error;
    allowed = false;
  }
  // Only a literal `true` allows (a truthy string or object is a deny).
  if (!allowed) throw fail('FORBIDDEN');
}

/**
 * Settles with `work`, or rejects with `CANCELLED` as soon as the client
 * cancels: a slow host hook never holds a cancelled call open.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(fail('CANCELLED'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(fail('CANCELLED'));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * The host `policy` for this call. A `FileSdkError` it throws is kept; any
 * other throw is `FORBIDDEN` (fail closed; the host's message is not echoed).
 */
async function policyFor(
  runtime: McpRuntime,
  identity: McpDataContext['identity'],
  signal: AbortSignal,
): Promise<UploadPolicy | undefined> {
  if (!runtime.policy) return undefined;
  try {
    return await untilAborted(
      Promise.resolve(
        runtime.policy({ principal: Object.freeze({ ...identity.principal }) }),
      ),
      signal,
    );
  } catch (error) {
    if (isFileSdkError(error)) throw error;
    throw fail('FORBIDDEN');
  }
}

/** The secret values of the server environment, computed once per env object. */
const secretsByEnv = new WeakMap<object, readonly string[]>();
export function runtimeSecrets(runtime: McpRuntime): readonly string[] {
  let secrets = secretsByEnv.get(runtime.env);
  if (!secrets) {
    secrets = secretValues(runtime.env);
    secretsByEnv.set(runtime.env, secrets);
  }
  return secrets;
}

/**
 * Last line of defence before a result leaves the server: every exact secret
 * value of the server environment (signing secrets, S3 secret key, Gemini
 * key, database/Redis passwords, ...) is replaced in text and
 * `structuredContent`; error results also get credential-shaped substrings
 * redacted (a driver error may quote a connection string).
 */
function scrubResult(
  result: McpToolResult,
  runtime: McpRuntime,
): McpToolResult {
  const secrets = runtimeSecrets(runtime);
  const patterns = result.isError === true;
  if (secrets.length === 0 && !patterns) return result;
  return scrubDeep(result, secrets, patterns) as McpToolResult;
}

/** The runtime's one `Files` instance, created from the server config on first use. */
export function runtimeFiles(runtime: McpRuntime): FileService {
  if (runtime.files) return runtime.files;
  if (!runtime.config) {
    throw fail('INVALID_CONFIG', {
      message:
        runtime.configError?.message ??
        'The MCP server configuration did not resolve. Run validate_config.',
    });
  }
  runtime.files = new FileService(runtime.config);
  return runtime.files;
}

/**
 * Runs one tool. Order: unknown name (throws `UnknownMcpToolError`), input
 * validation (removed `tenantId`/`ownerId`/`env` arguments get the 1.6.0
 * hint), the identity rule (`data` tools without an identity answer
 * `MCP_IDENTITY_REQUIRED` and open no service), the per-minute budget
 * (`RATE_LIMITED`; before `authorize`, so a looping agent cannot hammer the
 * host hook), `authorize` (deny, throw, or non-`true` → `FORBIDDEN`; a client
 * cancel ends a slow hook with `CANCELLED`), `policy`, a concurrency slot for
 * long operations (`long` tools and any `wait: true`; released in `finally`),
 * then the handler, inside the `mcp` event origin (stored event rows get
 * `payload.via = 'mcp'`). Diagnostic tools count against the budget too.
 * Handler errors become an `isError` result (`errorResult`); every result is
 * scrubbed of the server's secret values (`scrubResult`). The whole call is
 * one `filevora.mcp.tool` span and one `filevora.mcp.tool.calls` point.
 */
export async function callMcpTool(
  name: string,
  args: Record<string, unknown>,
  ctx: McpCallContext,
): Promise<McpToolResult> {
  const { runtime } = ctx;
  const spec = selectTools(runtime).find((item) => item.name === name);
  const handler =
    spec?.mode === 'data' ? DATA_HANDLERS[name] : DIAG_HANDLERS[name];
  if (!spec || !handler) throw new UnknownMcpToolError(name);
  return tracedMcpCall(runtime, spec.name, spec.scope ?? 'none', (outcome) =>
    runTool(spec, handler, args, ctx, outcome).then((result) =>
      scrubResult(result, runtime),
    ),
  );
}

async function runTool(
  spec: McpToolSpec,
  handler: McpToolHandler | McpDataToolHandler,
  args: Record<string, unknown>,
  ctx: McpCallContext,
  outcome: McpCallOutcome,
): Promise<McpToolResult> {
  const { runtime } = ctx;
  const name = spec.name;
  const problem = validateMcpArguments(spec.inputSchema, args);
  if (problem !== null) {
    outcome.failed = true;
    return {
      content: [{ type: 'text', text: invalidArgumentsMessage(name, problem) }],
      isError: true,
    };
  }
  let lease: McpLease | undefined;
  try {
    if (spec.mode !== 'data') {
      await takeOrThrow(runtime);
      return await (handler as McpToolHandler)(args, ctx);
    }
    const identity = runtime.identity;
    if (!identity) throw fail('MCP_IDENTITY_REQUIRED');
    await takeOrThrow(runtime);
    await authorizeOrThrow(
      runtime,
      identity,
      spec.operation!,
      name,
      ctx.signal,
    );
    const policy = await policyFor(runtime, identity, ctx.signal);
    if (ctx.signal.aborted) throw fail('CANCELLED');
    const files = runtimeFiles(runtime);
    if (
      spec.long === true ||
      (Object.hasOwn(args, 'wait') && args.wait === true)
    ) {
      lease = await acquireOrThrow(runtime);
      if (ctx.signal.aborted) throw fail('CANCELLED');
    }
    return await runWithEventOrigin('mcp', () =>
      (handler as McpDataToolHandler)(args, {
        ...ctx,
        identity,
        files,
        request: {
          principal: identity.principal,
          ...(identity.ownerId !== undefined
            ? { ownerId: identity.ownerId }
            : {}),
          ...(policy ? { policy } : {}),
          ...(runtime.authorizeMany
            ? { authorizeMany: runtime.authorizeMany }
            : {}),
        },
        authorizeExtra: (operation) =>
          authorizeOrThrow(runtime, identity, operation, name, ctx.signal),
      }),
    );
  } catch (error) {
    outcome.failed = true;
    outcome.error = error;
    return errorResult(error);
  } finally {
    // Never throws; a lease that cannot be released expires by itself.
    await lease?.release();
  }
}

/**
 * A tool error result. A `FileSdkError` becomes `CODE: message` plus
 * `structuredContent.error`; any other error keeps its message, as in 1.5.0.
 * Credential-shaped substrings of the message are redacted (never truncated).
 */
export function errorResult(error: unknown): McpToolResult {
  if (isFileSdkError(error)) {
    const message = redactSecrets(error.message);
    const details = errorDetailsOf(error);
    return {
      content: [{ type: 'text', text: `${error.code}: ${message}` }],
      structuredContent: {
        error: {
          code: error.code,
          message,
          retryable: error.retryable,
          ...(error.resolution
            ? { documentationPath: error.resolution.documentationPath }
            : {}),
          ...(details ? { details } : {}),
        },
      },
      isError: true,
    };
  }
  return {
    content: [
      {
        type: 'text',
        text:
          error instanceof Error
            ? redactSecrets(error.message)
            : 'Tool failed.',
      },
    ],
    isError: true,
  };
}
