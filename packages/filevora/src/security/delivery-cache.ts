import { Redis } from 'ioredis';

const PREFIX = 'filevora:delivery:';

let client: Redis | null | undefined;

function enabled(): boolean {
  const flag = process.env.FILEVORA_DELIVERY_URL_CACHE_ENABLED?.trim();
  if (flag === '0' || flag === 'false') return false;
  return true;
}

function redisUrl(): string {
  return (
    process.env.FILES_REDIS_URL?.trim() || process.env.REDIS_URL?.trim() || ''
  );
}

async function ready(redis: Redis): Promise<void> {
  if (redis.status === 'wait') await redis.connect();
  const stream = (redis as unknown as { stream?: { unref?: () => void } })
    .stream;
  stream?.unref?.();
}

function connection(): Redis | null {
  if (!enabled()) return null;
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

function ttlSeconds(): number {
  const parsed = Number(process.env.FILEVORA_DELIVERY_URL_CACHE_TTL_SECONDS);
  if (Number.isFinite(parsed) && parsed >= 30 && parsed <= 86_400)
    return parsed;
  return 300;
}

export function deliveryCacheKey(parts: {
  tenantId: string;
  assetId: string;
  salt: string;
  audience: string;
}): string {
  return `${PREFIX}${parts.tenantId}:${parts.assetId}:${parts.salt}:${parts.audience}`;
}

export async function readDeliveryCache<T>(key: string): Promise<T | null> {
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

export async function writeDeliveryCache(
  key: string,
  value: unknown,
  ttl = ttlSeconds(),
): Promise<void> {
  const redis = connection();
  if (!redis) return;
  try {
    await ready(redis);
    await redis.set(key, JSON.stringify(value), 'EX', ttl);
  } catch {
    // Cache misses fall through to signing.
  }
}

/** Drop every cached URL map for one asset. Shared Redis stays isolated by prefix. */
export async function invalidateDeliveryCache(
  tenantId: string,
  assetId: string,
): Promise<void> {
  const redis = connection();
  if (!redis) return;
  const match = `${PREFIX}${tenantId}:${assetId}:*`;
  try {
    await ready(redis);
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(
        cursor,
        'MATCH',
        match,
        'COUNT',
        50,
      );
      cursor = next;
      if (keys.length > 0) await redis.del(...keys);
    } while (cursor !== '0');
  } catch {
    // A short TTL still expires stale URLs.
  }
}
