import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * MySQL named locks are session-scoped, not transaction-scoped.
 * The MySQL driver pushes names here and releases them after COMMIT/ROLLBACK.
 */
export const mysqlQuotaLockStore = new AsyncLocalStorage<string[]>();

export function trackMysqlQuotaLock(name: string): void {
  mysqlQuotaLockStore.getStore()?.push(name);
}
