import {
  executeArchivePrepareJob,
  type ArchiveJobPayload,
} from '../archive/async.js';
import { isFileSdkError } from '../errors/error.js';
import { getArchiveRow, updateArchiveRow } from '../archive/store.js';
import type { ResolvedConfig } from '../config/load.js';
import type { Sql } from '../metadata/sqlite.js';
import { FileService } from '../server/service.js';
import { openStorage } from '../storage/stage.js';

/** Worker entry: run an `archive` prepare job with a dedicated FileService instance. */
export async function runArchiveJobWithFiles(
  config: ResolvedConfig,
  sql: Sql,
  jobId: string | undefined,
  payload: ArchiveJobPayload,
): Promise<Record<string, unknown>> {
  const files = new FileService(config);
  const storage = await openStorage(config.storage);
  try {
    return await executeArchivePrepareJob({
      config,
      sql,
      storage,
      jobId,
      payload,
    });
  } catch (error) {
    const { touchJobRow } = await import('../jobs/store.js');
    const row = await getArchiveRow(
      sql,
      payload.archiveId,
      payload.principal.tenantId,
    );
    if (row && row.status === 'preparing') {
      await updateArchiveRow(sql, row.id, { status: 'failed' });
    }
    if (jobId) {
      await touchJobRow(sql, jobId, {
        state: 'failed',
        errorCode: isFileSdkError(error) ? error.code : 'INVALID_CONFIG',
        errorMessage:
          error instanceof Error ? error.message : 'Archive job failed.',
      });
    }
    throw error;
  } finally {
    await storage.close?.();
    await files.close();
  }
}
