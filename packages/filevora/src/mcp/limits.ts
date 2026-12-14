/**
 * MCP limits (ADR 0038, D16). Step 05 lands the interface and a no-op
 * limiter owned by each `createFilesMcpHandler`; step 06 adds the in-process
 * (stdio) and Redis-shared (HTTP) implementations and enforces them.
 */

/** @experimental Per-handler overrides of the `mcp.*` limit settings (ADR 0038, D16). */
export interface McpLimits {
  /** Tool calls and resource reads per principal per minute. Default `mcp.rateLimitPerMinute`. */
  rateLimitPerMinute?: number;
  /** Concurrent long operations per principal. Default `mcp.maxConcurrentOperations`. */
  maxConcurrentOperations?: number;
  /** Cap on every `limit` / `maxResults` argument. Default `mcp.maxResults`. */
  maxResults?: number;
  /** Decision while Redis is unavailable. Default `mcp.limitsOnRedisError`. */
  onRedisError?: 'allow' | 'deny';
}

/** Outcome of one limiter check. */
export type McpLimitDecision =
  { allowed: true } | { allowed: false; retryAfterSeconds: number };

/** A held concurrency slot; `release()` frees it (idempotent). */
export interface McpLease {
  release(): Promise<void>;
}

export interface McpLimiter {
  /** Counts one tool call or resource read for `key`. */
  take(key: string): Promise<McpLimitDecision>;
  /** Takes a concurrency slot for a long operation, or answers why not. */
  acquire(key: string): Promise<McpLease | McpLimitDecision>;
  /** Releases the limiter's connections. Idempotent. */
  close(): Promise<void>;
}

/** Allows everything and holds nothing (step 05 placeholder). */
export function noopLimiter(): McpLimiter {
  const lease: McpLease = { release: async () => {} };
  return {
    take: async () => ({ allowed: true }),
    acquire: async () => lease,
    close: async () => {},
  };
}
