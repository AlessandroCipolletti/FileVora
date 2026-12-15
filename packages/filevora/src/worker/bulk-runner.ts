import { executeBulkJob, type BulkJobPayload } from '../bulk/async.js';
import { getBulkRunRow, updateBulkRunReport } from '../bulk/store.js';
import { isFileSdkError } from '../errors/error.js';
import { nowIso } from '../ids.js';
import type { ResolvedConfig } from '../config/load.js';
import type { Sql } from '../metadata/sqlite.js';
import { FileService } from '../server/service.js';

/** Worker entry: run a `bulk` job with a dedicated FileService instance. */
export async function runBulkJobWithFiles(
  config: ResolvedConfig,
  sql: Sql,
  jobId: string | undefined,
  payload: BulkJobPayload,
): Promise<Record<string, unknown>> {
  const files = new FileService(config);
  try {
    return await executeBulkJob(files, sql, config, jobId, payload);
  } catch (error) {
    const { touchJobRow } = await import('../jobs/store.js');
    if (jobId) {
      await touchJobRow(sql, jobId, {
        state: 'failed',
        errorCode: isFileSdkError(error) ? error.code : 'INVALID_CONFIG',
        errorMessage:
          error instanceof Error ? error.message : 'Bulk job failed.',
      });
    }
    const row = await getBulkRunRow(
      sql,
      payload.bulkId,
      payload.principal.tenantId,
    );
    if (row && row.state === 'running') {
      await updateBulkRunReport(sql, row.id, {
        state: 'failed',
        reportJson:
          row.report_json ??
          JSON.stringify({
            bulkId: row.id,
            operation: row.operation,
            mode: 'async',
            state: 'failed',
            total: 0,
            succeeded: 0,
            failed: 0,
            skipped: 0,
            items: [],
            startedAt: row.created_at,
            finishedAt: nowIso(),
          }),
        finishedAt: nowIso(),
      });
    }
    throw error;
  } finally {
    await files.close();
  }
}
