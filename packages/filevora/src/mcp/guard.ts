import { fail } from '../errors/error.js';
import type { MCP_TELEMETRY_RESOURCE_KINDS } from '../telemetry/catalog.js';
import { metricErrorCode, telemetryFor } from '../telemetry/index.js';
import type { McpScope } from './catalog.js';
import type { McpLease, McpLimitDecision, McpLimitKey } from './limits.js';
import { withErrorDetails } from './tools/shared.js';
import type { McpRuntime } from './types.js';

/**
 * Limits and telemetry around one MCP tool call or resource read (ADR 0038,
 * D12, D16), shared by the tool dispatcher (`registry.ts`) and the resource
 * handlers (`resources.ts`).
 *
 * The limit key is always the server-side identity (the configured stdio
 * identity, or the principal the host `authenticate` returned); a stdio
 * server without identity uses one fixed key. Spans and metrics carry the
 * tool name (closed catalog list), scope, transport, outcome, and error code
 * only: never arguments, results, URLs, paths, names, or the principal.
 */

/** `filevora.mcp.tool` value: a catalog tool name or a resource kind. */
export type McpCallLabel =
  string | (typeof MCP_TELEMETRY_RESOURCE_KINDS)[number];

/** Key of a stdio server without identity (one process, one budget). */
const STDIO_KEY: McpLimitKey = { tenantId: '', principalId: 'stdio' };

/** The budget a call counts against: server-side identity only. */
export function limitKeyOf(runtime: McpRuntime): McpLimitKey {
  const principal = runtime.identity?.principal;
  return principal
    ? { tenantId: principal.tenantId, principalId: principal.id }
    : STDIO_KEY;
}

/** `RATE_LIMITED` with `details = { limit, retryAfterSeconds }`. */
function rateLimited(
  decision: Extract<McpLimitDecision, { allowed: false }>,
): never {
  const what =
    decision.limit === 'rate'
      ? 'Too many MCP calls for this principal.'
      : 'Too many long MCP operations are running for this principal.';
  throw withErrorDetails(
    fail('RATE_LIMITED', {
      message: `${what} Retry after ${decision.retryAfterSeconds} s.`,
    }),
    { limit: decision.limit, retryAfterSeconds: decision.retryAfterSeconds },
  );
}

/** Counts one call against the per-minute budget; throws `RATE_LIMITED` over it. */
export async function takeOrThrow(runtime: McpRuntime): Promise<void> {
  if (!runtime.limiter) return;
  const decision = await runtime.limiter.take(limitKeyOf(runtime));
  if (!decision.allowed) rateLimited(decision);
}

/**
 * A concurrency slot for a long operation (`long` tools, any `wait: true`);
 * throws `RATE_LIMITED` when the principal already runs the maximum. The
 * caller releases the lease in `finally`.
 */
export async function acquireOrThrow(
  runtime: McpRuntime,
): Promise<McpLease | undefined> {
  if (!runtime.limiter) return undefined;
  const decision = await runtime.limiter.acquire(limitKeyOf(runtime));
  if (!decision.allowed) rateLimited(decision);
  return decision.lease;
}

/** What `fn` reports about a call that ended with an error result instead of a throw. */
export interface McpCallOutcome {
  failed: boolean;
  error?: unknown;
}

/**
 * Runs `fn` inside the `filevora.mcp.tool` span and counts it in
 * `filevora.mcp.tool.calls`. A throw, or `outcome.failed` set by `fn` (tool
 * error results), is outcome `error` with the error code (`_OTHER` outside the
 * catalog). No-op telemetry when the runtime has no resolved config.
 */
export async function tracedMcpCall<T>(
  runtime: McpRuntime,
  tool: McpCallLabel,
  scope: McpScope | 'none',
  fn: (outcome: McpCallOutcome) => Promise<T>,
): Promise<T> {
  const outcome: McpCallOutcome = { failed: false };
  const config = runtime.config ?? runtime.files?.config;
  if (!config) return fn(outcome);
  const tel = telemetryFor(config);
  try {
    return await tel.span(
      'filevora.mcp.tool',
      () => ({
        'filevora.mcp.tool': tool,
        'filevora.mcp.scope': scope,
        'filevora.mcp.transport': runtime.transport,
        'filevora.tenant.id': runtime.identity?.principal.tenantId,
      }),
      async (span) => {
        try {
          const value = await fn(outcome);
          if (outcome.failed) span.fail(outcome.error);
          span.set({
            'filevora.outcome': outcome.failed ? 'error' : 'success',
          });
          return value;
        } catch (error) {
          outcome.failed = true;
          outcome.error = error;
          span.set({ 'filevora.outcome': 'error' });
          throw error;
        }
      },
    );
  } finally {
    if (tel.metering) {
      tel.count('filevora.mcp.tool.calls', 1, {
        'filevora.mcp.tool': tool,
        'filevora.mcp.transport': runtime.transport,
        'filevora.outcome': outcome.failed ? 'error' : 'success',
        ...(outcome.failed
          ? { 'filevora.error.code': metricErrorCode(outcome.error) }
          : {}),
      });
    }
  }
}
