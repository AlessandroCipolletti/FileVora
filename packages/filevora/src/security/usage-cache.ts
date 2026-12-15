import { createHash } from 'node:crypto';
import path from 'node:path';
import { Redis } from 'ioredis';

const PREFIX = 'filevora:usage:v2:';

let client: Redis | null | undefined;

function redisUrl(): string {
  return process.env.REDIS_URL?.trim() || '';
}

async function ready(redis: Redis): Promise<void> {
  if (redis.status === 'wait') await redis.connect();
  const stream = (redis as unknown as { stream?: { unref?: () => void } })
    .stream;
  stream?.unref?.();
}

function connection(): Redis | null {
  if (client !== undefined) return client;
  const url = redisUrl();
  if (!url) {
    client = null;
    return null;
  }
  try {
    client = new Redis(url, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      lazyConnect: true,
      connectTimeout: 1000,
      commandTimeout: 1000,
    });
    client.on('error', () => undefined);
    return client;
  } catch {
    client = null;
    return null;
  }
}

/**
 * Prefix for usage cache keys. When `scope` is set (test env: metadata DB path
 * via `queueScope`), keys are isolated so parallel tests sharing one Redis and
 * the same tenantId cannot invalidate each other's reports.
 */
export function usageCachePrefix(scope?: string): string {
  if (!scope) return PREFIX;
  const hash = createHash('sha256')
    .update(path.resolve(scope))
    .digest('hex')
    .slice(0, 20);
  return `${PREFIX}${hash}:`;
}

/** Cache key for a tenant usage report, optionally narrowed to one owner. */
export function usageCacheKey(
  tenantId: string,
  ownerId?: string,
  scope?: string,
): string {
  const prefix = usageCachePrefix(scope);
  return ownerId
    ? `${prefix}${tenantId}:owner:${ownerId}`
    : `${prefix}${tenantId}`;
}

export async function readUsageCache<T>(key: string): Promise<T | null> {
  const redis = connection();
  if (!redis) return null;
  try {
    await ready(redis);
    const raw = await redis.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * Write a usage report. `ttlSeconds` of 0 or less skips the write (cache disabled).
 */
export async function writeUsageCache(
  key: string,
  value: unknown,
  ttlSeconds: number,
): Promise<void> {
  if (!(ttlSeconds > 0)) return;
  const redis = connection();
  if (!redis) return;
  try {
    await ready(redis);
    await redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
  } catch {
    // Misses fall through to the database.
  }
}

/** Drop every cached usage report for one tenant (tenant-wide and owner-scoped). */
export async function invalidateUsageCache(
  tenantId: string,
  scope?: string,
): Promise<void> {
  const redis = connection();
  if (!redis) return;
  // Exact tenant key + owner-scoped keys only. Do not use `${tenantId}*` —
  // that would also delete reports for tenants whose ids share a prefix.
  const prefix = usageCachePrefix(scope);
  const tenantKey = usageCacheKey(tenantId, undefined, scope);
  const ownerMatch = `${prefix}${tenantId}:owner:*`;
  try {
    await ready(redis);
    await redis.del(tenantKey);
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(
        cursor,
        'MATCH',
        ownerMatch,
        'COUNT',
        50,
      );
      cursor = next;
      if (keys.length > 0) await redis.del(...keys);
    } while (cursor !== '0');
  } catch {
    // A short TTL still expires stale reports.
  }
}
