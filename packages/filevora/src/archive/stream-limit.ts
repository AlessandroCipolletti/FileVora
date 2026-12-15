import { createHash } from 'node:crypto';
import { Redis } from 'ioredis';
import { fail } from '../errors/error.js';

const PREFIX = 'filevora:archive:streams:';
const ACQUIRE_SCRIPT = `
local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2])) end
if c > tonumber(ARGV[1]) then
  redis.call('DECR', KEYS[1])
  return 0
end
return 1
`;
const RELEASE_SCRIPT = `
local c = redis.call('DECR', KEYS[1])
if c <= 0 then redis.call('DEL', KEYS[1]) end
return c
`;

export interface ArchiveStreamLease {
  release(): Promise<void>;
}

export interface ArchiveStreamLimiter {
  acquire(tenantId: string): Promise<ArchiveStreamLease>;
  close(): Promise<void>;
}

function tenantKey(tenantId: string): string {
  const hash = createHash('sha256').update(tenantId).digest('hex').slice(0, 32);
  return `${PREFIX}{${hash}}`;
}

export function createMemoryArchiveStreamLimiter(
  maxConcurrent: number,
): ArchiveStreamLimiter {
  const active = new Map<string, number>();
  return {
    async acquire(tenantId) {
      const count = active.get(tenantId) ?? 0;
      if (count >= maxConcurrent) {
        throw fail('RATE_LIMITED', {
          message: 'Too many concurrent archive streams for this tenant.',
          context: {
            limit: 'archiveStreams',
            maxConcurrent,
          },
        });
      }
      active.set(tenantId, count + 1);
      let released = false;
      return {
        release: async () => {
          if (released) return;
          released = true;
          const left = (active.get(tenantId) ?? 1) - 1;
          if (left <= 0) active.delete(tenantId);
          else active.set(tenantId, left);
        },
      };
    },
    async close() {
      active.clear();
    },
  };
}

type LimiterRedis = Redis & {
  filevoraArchiveAcquire(
    key: string,
    max: number,
    ttlSec: number,
  ): Promise<number>;
  filevoraArchiveRelease(key: string): Promise<number>;
};

export function createRedisArchiveStreamLimiter(input: {
  url: string;
  maxConcurrent: number;
  keyTtlSeconds?: number;
}): ArchiveStreamLimiter {
  const ttl = input.keyTtlSeconds ?? 7200;
  const redis = new Redis(input.url, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    lazyConnect: true,
    connectionName: 'filevora:archive:streams',
  }) as LimiterRedis;
  redis.defineCommand('filevoraArchiveAcquire', {
    numberOfKeys: 1,
    lua: ACQUIRE_SCRIPT,
  });
  redis.defineCommand('filevoraArchiveRelease', {
    numberOfKeys: 1,
    lua: RELEASE_SCRIPT,
  });
  let connected = false;
  const connect = async () => {
    if (!connected) {
      await redis.connect();
      connected = true;
    }
  };
  return {
    async acquire(tenantId) {
      await connect();
      const key = tenantKey(tenantId);
      const ok = await redis.filevoraArchiveAcquire(
        key,
        input.maxConcurrent,
        ttl,
      );
      if (ok !== 1) {
        throw fail('RATE_LIMITED', {
          message: 'Too many concurrent archive streams for this tenant.',
          context: {
            limit: 'archiveStreams',
            maxConcurrent: input.maxConcurrent,
          },
        });
      }
      let released = false;
      return {
        release: async () => {
          if (released) return;
          released = true;
          try {
            await redis.filevoraArchiveRelease(key);
          } catch {
            // Best effort; TTL on the key limits drift.
          }
        },
      };
    },
    async close() {
      try {
        if (connected) await redis.quit();
      } catch {
        redis.disconnect();
      }
    },
  };
}
