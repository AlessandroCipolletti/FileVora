# RATE_LIMITED

Too many requests. Slow down and retry later.

Category: `quota`. HTTP 429. Retryable: true.

An MCP client exceeded `FILEVORA_MCP_RATE_LIMIT_PER_MINUTE` or `FILEVORA_MCP_MAX_CONCURRENT_OPERATIONS` for its principal (HTTP, shared across all instances through Redis) or process (stdio), or the limit store was unavailable with `FILEVORA_MCP_LIMITS_ON_REDIS_ERROR=deny`. Experimental (MCP server, Filevora 1.6.0).

## What triggers it

- **Calls per minute** (`details.limit: "rate"`). Every tool call and every resource read (`resources/list`, `resources/read`) counts, diagnostic tools included. Default 120 per minute (`FILEVORA_MCP_RATE_LIMIT_PER_MINUTE`, `mcp.rateLimitPerMinute`, or `limits.rateLimitPerMinute` of `createFilesMcpHandler`). The budget is a sliding window: calls of the previous minute fade out gradually instead of resetting at a minute boundary. Calls refused by the limit do not use up budget, nor do calls the MCP SDK rejects at input validation (they never reach the limiter). The budget is checked after the identity rule and before the host `authorize` callback, so a looping agent does not reach the host's authorization code.
- **Concurrent long operations** (`details.limit: "concurrency"`). `import_from_url`, `reprocess_file`, `describe_file`, `upload_local_file`, and any call with `wait: true` hold one slot while they run. Default 2 (`FILEVORA_MCP_MAX_CONCURRENT_OPERATIONS`, `mcp.maxConcurrentOperations`, `limits.maxConcurrentOperations`). A slot is released when the call ends, also on error or cancellation.
- **Limit store unavailable** with `deny`. See below.

## Who shares a budget

- **HTTP** (`createFilesMcpHandler`, `createNextMcpHandlers`): one budget per principal, that is the `tenantId` and `id` returned by the host `authenticate` callback, shared by every handler instance and process through the Redis of `REDIS_URL`. Two pods serving the same principal count against the same budget. Redis keys are `filevora:mcp:rl:{h}` and `filevora:mcp:cc:{h}`, where `h` is a hash of tenant and principal (raw ids never reach Redis). Every key has a TTL (two minutes for the rate key, one minute for the concurrency key, renewed while an operation runs), so an idle principal leaves nothing behind. A process that crashes during a long operation frees its slot within one minute. Needs Redis 5 or later.
- **stdio** (`filevora mcp`): one budget per process, in memory.

Tool arguments never choose the budget: it comes from the server-side identity only.

## The error

A tool call answers an `isError` result (over HTTP with status 200, as MCP tool errors are):

```json
{
  "isError": true,
  "content": [{ "type": "text", "text": "RATE_LIMITED: Too many MCP calls for this principal. Retry after 12 s." }],
  "structuredContent": {
    "error": {
      "code": "RATE_LIMITED",
      "message": "Too many MCP calls for this principal. Retry after 12 s.",
      "retryable": true,
      "documentationPath": "docs/errors/RATE_LIMITED.md",
      "details": { "limit": "rate", "retryAfterSeconds": 12 }
    }
  }
}
```

A resource request answers a JSON-RPC error with the message `RATE_LIMITED: ...` and `data: { code: "RATE_LIMITED", retryable: true, limit, retryAfterSeconds }`.

`retryAfterSeconds` is the server's estimate of when the next call fits (at least 1).

## When Redis is unavailable (HTTP)

Each limit check waits at most 250 ms for Redis. After a timeout or an error, the handler skips Redis for 5 seconds, then tries again. During that time `FILEVORA_MCP_LIMITS_ON_REDIS_ERROR` (`mcp.limitsOnRedisError`, `limits.onRedisError`) decides:

- `allow` (default, fail-open): calls run without limits. Each such decision increments the metric `filevora.mcp.limit.unavailable` (`filevora.mcp.limit.decision = allow`), and the handler writes one warning line to stderr per outage window (no URL, no key).
- `deny` (fail-closed): every call answers `RATE_LIMITED` with `retryAfterSeconds: 5`.

The default is fail-open because the limits protect against runaway agent loops, not against unauthorized access: every call is still authenticated, authorized, scope-gated, and bounded by `FILEVORA_MCP_MAX_RESULTS`, link TTL caps, and storage quotas, and a Redis outage already stops the processing queue. Set `deny` when strict enforcement matters more than availability.

## Resolutions

- wait_and_retry: Wait retryAfterSeconds, then retry; reduce tool-call loops.
- raise_limit: Raise FILEVORA_MCP_RATE_LIMIT_PER_MINUTE or limits.rateLimitPerMinute if the host can afford the load.
