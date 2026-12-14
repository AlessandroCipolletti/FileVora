import { createHash, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { fail } from '../errors/error.js';
import { MCP_LIMITS_SPEC } from './catalog.js';

/**
 * MCP limits (ADR 0038, D16): calls per minute and concurrent long
 * operations per principal. Two implementations of one internal interface:
 *
 * - `createMemoryLimiter` (stdio): one operator, one process, so the budget
 *   lives in memory.
 * - `createRedisLimiter` (HTTP): one budget shared by every handler instance
 *   through Redis. One lazily created `ioredis` connection per limiter (never
 *   per call, never the BullMQ connection), atomic Lua scripts on keys that
 *   carry only a hash of tenant + principal, a TTL on every key, no `SCAN` or
 *   `KEYS`. Every Redis round trip is bounded (`timeoutMs`); a failure opens a
 *   circuit for `circuitMs`, during which no Redis call is made and the
 *   configured policy (`allow` = fail-open, default; `deny`) decides.
 *
 * Only `McpLimits` is public (re-exported as a type by `filevora/mcp`).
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

/** Effective limits of one runtime (config values with handler overrides applied). */
export interface ResolvedMcpLimits {
  rateLimitPerMinute: number;
  maxConcurrentOperations: number;
  maxResults: number;
  onRedisError: 'allow' | 'deny';
}

export type McpLimitKind = 'rate' | 'concurrency';

/** Outcome of one limiter check. `degraded`: taken without the limit store. */
export type McpLimitDecision =
  | { allowed: true; degraded?: boolean }
  | {
      allowed: false;
      limit: McpLimitKind;
      retryAfterSeconds: number;
      degraded?: boolean;
    };

/** A held concurrency slot; `release()` frees it (idempotent, never throws). */
export interface McpLease {
  release(): Promise<void>;
}

/** Server-side identity a budget belongs to (never a tool argument). */
export interface McpLimitKey {
  tenantId: string;
  principalId: string;
}

export interface McpLimiter {
  /** Counts one tool call or resource read for `key`. */
  take(key: McpLimitKey): Promise<McpLimitDecision>;
  /** Takes a concurrency slot for a long operation; `lease` is present when allowed. */
  acquire(key: McpLimitKey): Promise<McpLimitDecision & { lease?: McpLease }>;
  /** Releases the limiter's connection and timers. Idempotent. */
  close(): Promise<void>;
}

/** Schema bounds of the `mcp.*` limit options (`config/schema.ts`). */
const BOUNDS = {
  rateLimitPerMinute: [1, 100_000],
  maxConcurrentOperations: [1, 20],
  maxResults: [1, 100],
} as const;

/** Defaults of the `mcp.*` limit options when no config is known. */
const DEFAULT_LIMITS: ResolvedMcpLimits = {
  rateLimitPerMinute: 120,
  maxConcurrentOperations: 2,
  maxResults: 50,
  onRedisError: 'allow',
};

/**
 * The effective limits: `overrides` (validated like the config options;
 * `INVALID_CONFIG` names the option, never the value) over `config`, over the
 * documented defaults.
 */
export function resolveMcpLimits(
  config: Partial<ResolvedMcpLimits> | null | undefined,
  overrides?: McpLimits,
  label = 'limits',
): ResolvedMcpLimits {
  const resolved: ResolvedMcpLimits = {
    rateLimitPerMinute:
      config?.rateLimitPerMinute ?? DEFAULT_LIMITS.rateLimitPerMinute,
    maxConcurrentOperations:
      config?.maxConcurrentOperations ?? DEFAULT_LIMITS.maxConcurrentOperations,
    maxResults: config?.maxResults ?? DEFAULT_LIMITS.maxResults,
    onRedisError:
      (config as { limitsOnRedisError?: 'allow' | 'deny' } | null | undefined)
        ?.limitsOnRedisError ??
      config?.onRedisError ??
      DEFAULT_LIMITS.onRedisError,
  };
  if (overrides === undefined) return resolved;
  if (overrides === null || typeof overrides !== 'object')
    throw fail('INVALID_CONFIG', {
      message: `${label} must be an object.`,
    });
  for (const key of Object.keys(BOUNDS) as Array<keyof typeof BOUNDS>) {
    const value = overrides[key];
    if (value === undefined) continue;
    const [min, max] = BOUNDS[key];
    if (!Number.isInteger(value) || value < min || value > max)
      throw fail('INVALID_CONFIG', {
        message: `${label}.${key} must be an integer from ${min} to ${max}.`,
      });
    resolved[key] = value;
  }
  if (overrides.onRedisError !== undefined) {
    if (overrides.onRedisError !== 'allow' && overrides.onRedisError !== 'deny')
      throw fail('INVALID_CONFIG', {
        message: `${label}.onRedisError must be allow or deny.`,
      });
    resolved.onRedisError = overrides.onRedisError;
  }
  return resolved;
}

/**
 * The Redis key part of a budget: the first 32 hex characters of
 * sha256(tenantId + NUL + principalId). Raw tenant and principal ids never
 * appear in Redis.
 */
export function limitKeyHash(key: McpLimitKey): string {
  return createHash('sha256')
    .update(`${key.tenantId}\0${key.principalId}`)
    .digest('hex')
    .slice(0, 32);
}

/** Rate key (a hash with fields `w`, `c`, `p`); `{…}` is a Redis Cluster hash tag. */
export function rateKey(key: McpLimitKey): string {
  return `${MCP_LIMITS_SPEC.http.keyPrefix}rl:{${limitKeyHash(key)}}`;
}

/** Concurrency key (a sorted set of lease ids scored by expiry, ms). */
export function concurrencyKey(key: McpLimitKey): string {
  return `${MCP_LIMITS_SPEC.http.keyPrefix}cc:{${limitKeyHash(key)}}`;
}

const NOOP_LEASE: McpLease = Object.freeze({ release: async () => {} });

/** Allows everything and holds nothing (runtimes without limits, e.g. the test shim). */
export function noopLimiter(): McpLimiter {
  return {
    take: async () => ({ allowed: true }),
    acquire: async () => ({ allowed: true, lease: NOOP_LEASE }),
    close: async () => {},
  };
}

const MINUTE_MS = MCP_LIMITS_SPEC.windowMs;

/** Whole seconds (at least 1) until `ms` milliseconds have passed. */
function seconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

/**
 * In-process limits (stdio, D16): a sliding log of call times (at most
 * `rateLimitPerMinute` entries per key) and a counter of running long
 * operations. A stdio process serves one identity, so it holds one or two
 * keys.
 */
export function createMemoryLimiter(
  limits: ResolvedMcpLimits,
  now: () => number = Date.now,
): McpLimiter {
  const calls = new Map<string, number[]>();
  const running = new Map<string, number>();
  return {
    async take(key) {
      const id = limitKeyHash(key);
      const at = now();
      const log = (calls.get(id) ?? []).filter((t) => t > at - MINUTE_MS);
      if (log.length >= limits.rateLimitPerMinute) {
        calls.set(id, log);
        return {
          allowed: false,
          limit: 'rate',
          retryAfterSeconds: seconds(log[0]! + MINUTE_MS - at),
        };
      }
      log.push(at);
      calls.set(id, log);
      return { allowed: true };
    },
    async acquire(key) {
      const id = limitKeyHash(key);
      const active = running.get(id) ?? 0;
      if (active >= limits.maxConcurrentOperations) {
        return { allowed: false, limit: 'concurrency', retryAfterSeconds: 1 };
      }
      running.set(id, active + 1);
      let released = false;
      return {
        allowed: true,
        lease: {
          release: async () => {
            if (released) return;
            released = true;
            const left = (running.get(id) ?? 1) - 1;
            if (left <= 0) running.delete(id);
            else running.set(id, left);
          },
        },
      };
    },
    async close() {
      calls.clear();
      running.clear();
    },
  };
}

/**
 * Sliding-window counter over one hash key. `TIME` is the server clock (no
 * skew between instances; needs effects replication, Redis ≥ 5). Fields: `w`
 * window index, `c` count in `w`, `p` count in `w - 1`. Denied calls are not
 * counted. Returns `{allowed, retryMs}`.
 */
const RATE_SCRIPT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local n = math.floor(now / window)
local v = redis.call('HMGET', KEYS[1], 'w', 'c', 'p')
local w = tonumber(v[1])
local c = tonumber(v[2]) or 0
local p = tonumber(v[3]) or 0
if w ~= n then
  if w == n - 1 then p = c else p = 0 end
  c = 0
end
local elapsed = now - n * window
local weighted = p * (window - elapsed) / window + c + 1
if weighted > limit then
  redis.call('HSET', KEYS[1], 'w', n, 'c', c, 'p', p)
  redis.call('PEXPIRE', KEYS[1], 2 * window)
  local retry
  if c + 1 > limit then
    retry = (window - elapsed) + math.max(0, window - (limit - 1) * window / c)
  else
    retry = (window - elapsed) - (limit - c - 1) * window / p
  end
  retry = math.ceil(retry)
  if retry < 1 then retry = 1 end
  return {0, retry}
end
redis.call('HSET', KEYS[1], 'w', n, 'c', c + 1, 'p', p)
redis.call('PEXPIRE', KEYS[1], 2 * window)
return {1, 0}
`;

/**
 * One lease per long operation in a sorted set scored by expiry. Expired
 * leases (a crashed instance never releases) are dropped first. The key TTL
 * is the newest lease's expiry, so an idle principal costs nothing.
 */
const ACQUIRE_SCRIPT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local max = tonumber(ARGV[2])
local lease = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) < max then
  redis.call('ZADD', KEYS[1], now + lease, ARGV[1])
  redis.call('PEXPIRE', KEYS[1], lease)
  return {1, 0}
end
local first = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
local retry = math.ceil(tonumber(first[2]) - now)
if retry < 1 then retry = 1 end
return {0, retry}
`;

/** Extends a held lease (and the key TTL); a lease that already expired stays gone. */
const RENEW_SCRIPT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local lease = tonumber(ARGV[2])
if redis.call('ZSCORE', KEYS[1], ARGV[1]) then
  redis.call('ZADD', KEYS[1], 'XX', now + lease, ARGV[1])
  redis.call('PEXPIRE', KEYS[1], lease)
  return 1
end
return 0
`;

/** Name the limiter's connection carries in `CLIENT LIST`. */
export const MCP_LIMITER_CONNECTION_NAME = 'filevora:mcp:limiter';

export interface RedisLimiterOptions {
  /** `config.queue.redisUrl`. Never logged. */
  url: string;
  limits: ResolvedMcpLimits;
  /** Called for every decision taken without Redis (→ `filevora.mcp.limit.unavailable`). */
  onDegraded?: (kind: McpLimitKind, decision: 'allow' | 'deny') => void;
  /** One line per circuit opening (no URL, no key, no error text). */
  warn?: (line: string) => void;
  /** Internal knobs (tests): lease length, renew interval, window, round-trip cap, circuit, connect budget (ms). */
  leaseMs?: number;
  renewMs?: number;
  windowMs?: number;
  timeoutMs?: number;
  circuitMs?: number;
  connectTimeoutMs?: number;
  /** Internal (tests): suffix of the connection name. */
  connectionName?: string;
}

type ScriptReply = [number, number];
type LimiterRedis = Redis & {
  filevoraMcpRate(
    key: string,
    limit: number,
    windowMs: number,
  ): Promise<ScriptReply>;
  filevoraMcpAcquire(
    key: string,
    leaseId: string,
    max: number,
    leaseMs: number,
  ): Promise<ScriptReply>;
  filevoraMcpRenew(
    key: string,
    leaseId: string,
    leaseMs: number,
  ): Promise<number>;
};

class LimitStoreTimeout extends Error {
  constructor() {
    super('timeout');
    this.name = 'LimitStoreTimeout';
  }
}

/**
 * Redis-shared limits (HTTP, D16). See the module comment for the design.
 */
export function createRedisLimiter(options: RedisLimiterOptions): McpLimiter {
  const limits = options.limits;
  const leaseMs = options.leaseMs ?? MCP_LIMITS_SPEC.http.leaseMs;
  const renewMs = options.renewMs ?? MCP_LIMITS_SPEC.http.renewMs;
  const windowMs = options.windowMs ?? MINUTE_MS;
  const timeoutMs = options.timeoutMs ?? MCP_LIMITS_SPEC.http.timeoutMs;
  const circuitMs = options.circuitMs ?? MCP_LIMITS_SPEC.http.circuitMs;
  const connectTimeoutMs = options.connectTimeoutMs ?? 1_000;
  const connectionName = options.connectionName ?? MCP_LIMITER_CONNECTION_NAME;

  let client: LimiterRedis | undefined;
  let connecting: Promise<void> | undefined;
  let openUntil = 0;
  let closed = false;
  const renewTimers = new Set<NodeJS.Timeout>();

  const createClient = (): LimiterRedis => {
    const redis = new Redis(options.url, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: connectTimeoutMs,
      commandTimeout: timeoutMs,
      connectionName,
      // No background reconnect loop: the circuit decides when to try again.
      retryStrategy: () => null,
    });
    redis.on('error', () => undefined);
    redis.defineCommand('filevoraMcpRate', {
      numberOfKeys: 1,
      lua: RATE_SCRIPT,
    });
    redis.defineCommand('filevoraMcpAcquire', {
      numberOfKeys: 1,
      lua: ACQUIRE_SCRIPT,
    });
    redis.defineCommand('filevoraMcpRenew', {
      numberOfKeys: 1,
      lua: RENEW_SCRIPT,
    });
    return redis as LimiterRedis;
  };

  /**
   * The connected client. A connect runs in the background with its own
   * budget (`connectTimeoutMs`): a call waits for it at most `timeoutMs`, and a
   * connect that is still not ready after its budget is dropped, so the next
   * probe after the circuit starts a fresh one.
   */
  const ready = (): Promise<LimiterRedis> => {
    client ??= createClient();
    const redis = client;
    if (redis.status === 'ready') return Promise.resolve(redis);
    if (!connecting) {
      if (redis.status !== 'wait' && redis.status !== 'end') {
        // Closing after a failure: unavailable until the next probe.
        redis.disconnect();
        return Promise.reject(new LimitStoreTimeout());
      }
      const watchdog = setTimeout(() => {
        if (redis.status !== 'ready') redis.disconnect();
      }, connectTimeoutMs);
      watchdog.unref();
      connecting = redis
        .connect()
        .then(() => {
          // A Next.js route handler has no close(): never hold the process open.
          (
            redis as unknown as { stream?: { unref?: () => void } }
          ).stream?.unref?.();
        })
        .finally(() => {
          clearTimeout(watchdog);
          connecting = undefined;
        });
      connecting.catch(() => undefined);
    }
    return connecting.then(() => redis);
  };

  /** Runs one Redis round trip within `timeoutMs`, or throws. */
  const bounded = async <T>(
    work: (redis: LimiterRedis) => Promise<T>,
  ): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new LimitStoreTimeout()), timeoutMs);
    });
    const attempt = ready().then(work);
    attempt.catch(() => undefined);
    try {
      return await Promise.race([attempt, deadline]);
    } finally {
      clearTimeout(timer);
    }
  };

  const warnOpen = (): void => {
    const effect =
      limits.onRedisError === 'deny' ? 'denying calls' : 'not enforced';
    try {
      options.warn?.(
        `filevora mcp: rate-limit store unavailable; limits are ${effect} for up to ${Math.ceil(circuitMs / 1000)} s.\n`,
      );
    } catch {
      // A failing sink never fails a call.
    }
  };

  /** Opens the circuit after a failed round trip; drops a connection that stopped answering. */
  const failed = (): void => {
    const wasClosed = Date.now() >= openUntil;
    openUntil = Date.now() + circuitMs;
    if (client && client.status === 'ready') client.disconnect();
    if (wasClosed) warnOpen();
  };

  /** A Redis round trip guarded by the circuit; `undefined` when Redis was not used or failed. */
  const run = async <T>(
    work: (redis: LimiterRedis) => Promise<T>,
  ): Promise<{ value: T } | undefined> => {
    if (closed || Date.now() < openUntil) return undefined;
    try {
      return { value: await bounded(work) };
    } catch {
      failed();
      return undefined;
    }
  };

  const degraded = (kind: McpLimitKind): McpLimitDecision => {
    const decision = limits.onRedisError;
    try {
      options.onDegraded?.(kind, decision);
    } catch {
      // Telemetry never fails a call.
    }
    return decision === 'allow'
      ? { allowed: true, degraded: true }
      : {
          allowed: false,
          limit: kind,
          retryAfterSeconds: Math.ceil(circuitMs / 1000),
          degraded: true,
        };
  };

  return {
    async take(key) {
      const reply = await run((redis) =>
        redis.filevoraMcpRate(
          rateKey(key),
          limits.rateLimitPerMinute,
          windowMs,
        ),
      );
      if (!reply) return degraded('rate');
      const [allowed, retryMs] = reply.value;
      return Number(allowed) === 1
        ? { allowed: true }
        : {
            allowed: false,
            limit: 'rate',
            retryAfterSeconds: seconds(Number(retryMs)),
          };
    },

    async acquire(key) {
      const zkey = concurrencyKey(key);
      const leaseId = randomUUID();
      const reply = await run((redis) =>
        redis.filevoraMcpAcquire(
          zkey,
          leaseId,
          limits.maxConcurrentOperations,
          leaseMs,
        ),
      );
      if (!reply) {
        const decision = degraded('concurrency');
        return decision.allowed ? { ...decision, lease: NOOP_LEASE } : decision;
      }
      const [allowed, retryMs] = reply.value;
      if (Number(allowed) !== 1) {
        return {
          allowed: false,
          limit: 'concurrency',
          retryAfterSeconds: seconds(Number(retryMs)),
        };
      }
      // Keep the slot while the operation runs; a crashed process stops
      // renewing and the slot expires after `leaseMs`.
      const timer = setInterval(() => {
        void run((redis) => redis.filevoraMcpRenew(zkey, leaseId, leaseMs));
      }, renewMs);
      timer.unref();
      renewTimers.add(timer);
      let released = false;
      return {
        allowed: true,
        lease: {
          release: async () => {
            if (released) return;
            released = true;
            clearInterval(timer);
            renewTimers.delete(timer);
            // A failed release is harmless: the lease expires by itself.
            await run((redis) => redis.zrem(zkey, leaseId));
          },
        },
      };
    },

    async close() {
      if (closed) return;
      closed = true;
      for (const timer of renewTimers) clearInterval(timer);
      renewTimers.clear();
      const redis = client;
      client = undefined;
      if (!redis) return;
      if (redis.status === 'ready') {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          redis.quit().catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
          }),
        ]);
        clearTimeout(timer);
      }
      redis.disconnect();
    },
  };
}
