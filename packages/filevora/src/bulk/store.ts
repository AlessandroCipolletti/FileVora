import { nowIso } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import type {
  BulkOperation,
  BulkResult,
  BulkRunState,
} from '../types/index.js';

export interface BulkRunRow {
  id: string;
  tenant_id: string;
  principal_id: string;
  operation: BulkOperation;
  mode: string;
  state: BulkRunState;
  selection_json: string;
  params_json: string;
  report_json: string | null;
  job_id: string | null;
  idempotency_key: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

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

export async function getBulkRunRow(
  sql: Sql,
  bulkId: string,
  tenantId: string,
): Promise<BulkRunRow | undefined> {
  return sql.get<BulkRunRow>(
    `SELECT * FROM filevora_bulk_runs WHERE id = ? AND tenant_id = ?`,
    [bulkId, tenantId],
  );
}

export async function findBulkRunByIdempotencyKey(
  sql: Sql,
  tenantId: string,
  idempotencyKey: string,
): Promise<BulkRunRow | undefined> {
  return sql.get<BulkRunRow>(
    `SELECT * FROM filevora_bulk_runs WHERE tenant_id = ? AND idempotency_key = ?`,
    [tenantId, idempotencyKey],
  );
}

export async function updateBulkRunProgress(
  sql: Sql,
  bulkId: string,
  input: {
    state: BulkRunState;
    reportJson?: string;
    jobId?: string;
  },
): Promise<void> {
  const now = nowIso();
  const fields = ['state = ?', 'updated_at = ?'];
  const params: unknown[] = [input.state, now];
  if (input.reportJson !== undefined) {
    fields.push('report_json = ?');
    params.push(input.reportJson);
  }
  if (input.jobId !== undefined) {
    fields.push('job_id = ?');
    params.push(input.jobId);
  }
  params.push(bulkId);
  await sql.run(
    `UPDATE filevora_bulk_runs SET ${fields.join(', ')} WHERE id = ?`,
    params,
  );
}

export async function linkBulkRunJob(
  sql: Sql,
  bulkId: string,
  jobId: string,
): Promise<void> {
  await updateBulkRunProgress(sql, bulkId, { state: 'pending', jobId });
}
