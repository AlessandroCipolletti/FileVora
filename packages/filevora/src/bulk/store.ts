import { nowIso } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import type {
  BulkOperation,
  BulkResult,
  BulkRunState,
} from '../types/index.js';

export async function insertBulkRun(
  sql: Sql,
  row: {
    id: string;
    tenantId: string;
    principalId: string;
    operation: BulkOperation;
    mode: 'sync' | 'async';
    state: BulkRunState;
    selectionJson: string;
    paramsJson: string;
    idempotencyKey: string | null;
    createdAt: string;
    updatedAt: string;
  },
): Promise<void> {
  await sql.run(
    `INSERT INTO filevora_bulk_runs (
      id, tenant_id, principal_id, operation, mode, state,
      selection_json, params_json, report_json, job_id, idempotency_key,
      created_at, updated_at, finished_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, NULL)`,
    [
      row.id,
      row.tenantId,
      row.principalId,
      row.operation,
      row.mode,
      row.state,
      row.selectionJson,
      row.paramsJson,
      row.idempotencyKey,
      row.createdAt,
      row.updatedAt,
    ],
  );
}

export async function updateBulkRunReport(
  sql: Sql,
  bulkId: string,
  input: {
    state: BulkRunState;
    reportJson: string;
    finishedAt: string;
  },
): Promise<void> {
  const now = nowIso();
  await sql.run(
    `UPDATE filevora_bulk_runs
     SET state = ?, report_json = ?, updated_at = ?, finished_at = ?
     WHERE id = ?`,
    [input.state, input.reportJson, now, input.finishedAt, bulkId],
  );
}

export function bulkRunStateFromResult(result: BulkResult): BulkRunState {
  if (result.failed > 0 && result.succeeded === 0) return 'failed';
  return 'succeeded';
}
