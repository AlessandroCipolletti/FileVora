import { isFileSdkError } from '../errors/error.js';
import { type McpToolSpec, toolSpecs } from './catalog.js';
import { diagnosticHandlers } from './tools/diagnostics.js';
import { legacyHandlers } from './tools/legacy.js';
import type {
  McpCallContext,
  McpRuntime,
  McpToolHandler,
  McpToolResult,
} from './types.js';

/**
 * SDK-free tool dispatcher (ADR 0038). The SDK adapter (`server.ts`) and the
 * test shim (`stdio.ts` `handleMcpMessage`) both call `callMcpTool`, so every
 * transport runs the same selection, handlers, and error mapping.
 */

const HANDLERS: Readonly<Record<string, McpToolHandler>> = {
  ...diagnosticHandlers,
  ...legacyHandlers,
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

/** The catalog entries this runtime registers (identity, scopes, and transport applied). */
export function selectTools(runtime: McpRuntime): McpToolSpec[] {
  return toolSpecs({
    identity: runtime.identity !== null,
    scopes: runtime.scopes,
    transport: runtime.transport,
  });
}

/**
 * Runs one tool. Errors raised by a handler become an `isError` result
 * (`errorResult`); a name outside `selectTools(runtime)` throws
 * `UnknownMcpToolError`, which each adapter maps to its protocol behaviour.
 */
export async function callMcpTool(
  name: string,
  args: Record<string, unknown>,
  ctx: McpCallContext,
): Promise<McpToolResult> {
  const handler = selectTools(ctx.runtime).some((spec) => spec.name === name)
    ? HANDLERS[name]
    : undefined;
  if (!handler) throw new UnknownMcpToolError(name);
  try {
    return await handler(args, ctx);
  } catch (error) {
    return errorResult(error);
  }
}

/**
 * A tool error result. A `FileSdkError` becomes `CODE: message` plus
 * `structuredContent.error`; any other error keeps its message, as in 1.5.0.
 */
export function errorResult(error: unknown): McpToolResult {
  if (isFileSdkError(error)) {
    return {
      content: [{ type: 'text', text: `${error.code}: ${error.message}` }],
      structuredContent: {
        error: {
          code: error.code,
          message: error.message,
          retryable: error.retryable,
          ...(error.resolution
            ? { documentationPath: error.resolution.documentationPath }
            : {}),
        },
      },
      isError: true,
    };
  }
  return {
    content: [
      {
        type: 'text',
        text: error instanceof Error ? error.message : 'Tool failed.',
      },
    ],
    isError: true,
  };
}
