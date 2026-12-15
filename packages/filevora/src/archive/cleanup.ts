import { nowIso } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import type { StorageDriver } from '../types/index.js';
import { listExpiredArchives, updateArchiveRow } from './store.js';

export interface ArchiveCleanupReport {
  dryRun: boolean;
  archivesExpired: number;
  objectsDeleted: number;
}

export async function cleanupExpiredArchives(input: {
  sql: Sql;
  storage?: StorageDriver;
  dryRun?: boolean;
  nowIso?: string;
  tenantId?: string;
}): Promise<ArchiveCleanupReport> {
  const now = input.nowIso ?? nowIso();
  const rows = await listExpiredArchives(input.sql, now, input.tenantId);
  let objectsDeleted = 0;
  if (!input.dryRun && input.storage) {
    for (const row of rows) {
      if (row.prepared_key) {
        await input.storage
          .deleteObject(row.prepared_key)
          .catch(() => undefined);
        objectsDeleted += 1;
      }
      await updateArchiveRow(input.sql, row.id, {
        status: 'expired',
        preparedKey: null,
      });
    }
  }
  return {
    dryRun: Boolean(input.dryRun),
    archivesExpired: rows.length,
    objectsDeleted: input.dryRun ? 0 : objectsDeleted,
  };
}
