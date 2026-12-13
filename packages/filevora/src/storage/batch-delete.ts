import { fail } from '../errors/error.js';
import { redactString } from '../redact.js';
import type {
  StorageBatchDeleteResult,
  StorageDriver,
} from '../types/index.js';

const DEFAULT_CONCURRENCY = 8;

/** Drop empty keys and duplicates, keeping the first-seen order. */
export function uniqueKeys(keys: string[]): string[] {
  return [
    ...new Set(keys.filter((key) => typeof key === 'string' && key !== '')),
  ];
}

/** Run `worker` over `items` with at most `concurrency` in flight. */
export async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lanes = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      while (next < items.length) {
        const item = items[next] as T;
        next += 1;
        await worker(item);
      }
    }),
  );
}

/** Redacted `{ code, message }` for a failed delete. Never includes credentials. */
export function deleteFailure(error: unknown): {
  code: string;
  message: string;
} {
  const message =
    error instanceof Error && error.message
      ? error.message
      : 'The object could not be deleted.';
  return { code: 'STORAGE_UNAVAILABLE', message: redactString(message) };
}

/** Per-key deletes with bounded concurrency. Failures are collected, not thrown. */
export async function deleteOneByOne(
  remove: (key: string) => Promise<void>,
  keys: string[],
  concurrency: number,
): Promise<StorageBatchDeleteResult> {
  const result: StorageBatchDeleteResult = { deleted: 0, errors: [] };
  await runPool(keys, concurrency, async (key) => {
    try {
      await remove(key);
      result.deleted += 1;
    } catch (error) {
      result.errors.push({ key, ...deleteFailure(error) });
    }
  });
  return result;
}

/**
 * Delete `keys`. Uses `storage.deleteObjects` (batched) when the driver has it,
 * otherwise `deleteObject` per key with bounded concurrency (default 8).
 * Never throws for delete failures; they are returned in `errors`.
 */
export async function deleteKeys(
  storage: StorageDriver,
  keys: string[],
  options: { concurrency?: number } = {},
): Promise<StorageBatchDeleteResult> {
  const unique = uniqueKeys(keys);
  if (unique.length === 0) return { deleted: 0, errors: [] };
  if (storage.deleteObjects) {
    try {
      return await storage.deleteObjects(unique);
    } catch (error) {
      // A host driver broke the "never throws" contract: report every key.
      const failure = deleteFailure(error);
      return {
        deleted: 0,
        errors: unique.map((key) => ({ key, ...failure })),
      };
    }
  }
  return deleteOneByOne(
    (key) => storage.deleteObject(key),
    unique,
    options.concurrency ?? DEFAULT_CONCURRENCY,
  );
}

/**
 * Delete every key under `prefix`, except keys for which `keep` returns true.
 * Refuses an empty prefix, a prefix without `/`, a leading `/`, and a bare
 * first folder (`tenant/`): those would remove a bucket or a whole tenant.
 * Build prefixes as `${tenantPath(tenantId)}/${fileId}_...`.
 * `alsoDelete` keys go in the same batches even when the listing misses them
 * (they are not filtered by `keep`).
 * Listing failures throw before anything is deleted; delete failures are
 * returned in `errors`.
 */
export async function deleteByPrefix(
  storage: StorageDriver,
  prefix: string,
  options: {
    keep?: (key: string) => boolean;
    alsoDelete?: string[];
    concurrency?: number;
  } = {},
): Promise<StorageBatchDeleteResult> {
  const slash = prefix.indexOf('/');
  if (slash <= 0 || prefix.length === slash + 1) {
    throw fail('INVALID_CONFIG', {
      message:
        'Refusing to delete by an empty, bucket-wide, or tenant-wide prefix.',
    });
  }
  const listed = await storage.list(prefix);
  const keys = listed
    .map((item) => item.key)
    .filter((key) => key.startsWith(prefix) && !options.keep?.(key));
  if (options.alsoDelete) keys.push(...options.alsoDelete);
  return deleteKeys(
    storage,
    keys,
    options.concurrency === undefined
      ? {}
      : { concurrency: options.concurrency },
  );
}
