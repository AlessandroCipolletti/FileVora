import { nowIso } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import type {
  ArchiveItem,
  ArchiveMode,
  ArchiveSkipped,
  ArchiveStatus,
} from '../types/index.js';

export interface ArchiveRow {
  id: string;
  tenant_id: string;
  principal_id: string;
  status: ArchiveStatus;
  mode: ArchiveMode;
  items_json: string;
  skipped_json: string;
  total_bytes: number;
  filename: string;
  manifest_included: number;
  prepared_key: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export async function insertArchive(
  sql: Sql,
  row: {
    id: string;
    tenantId: string;
    principalId: string;
    status: ArchiveStatus;
    mode: ArchiveMode;
    itemsJson: string;
    skippedJson: string;
    totalBytes: number;
    filename: string;
    manifestIncluded: boolean;
    expiresAt: string;
    createdAt: string;
    updatedAt: string;
  },
): Promise<void> {
  await sql.run(
    `INSERT INTO filevora_archives (
      id, tenant_id, principal_id, status, mode,
      items_json, skipped_json, total_bytes, filename, manifest_included,
      prepared_key, expires_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    [
      row.id,
      row.tenantId,
      row.principalId,
      row.status,
      row.mode,
      row.itemsJson,
      row.skippedJson,
      row.totalBytes,
      row.filename,
      row.manifestIncluded ? 1 : 0,
      row.expiresAt,
      row.createdAt,
      row.updatedAt,
    ],
  );
}

export async function getArchiveRow(
  sql: Sql,
  archiveId: string,
  tenantId?: string,
): Promise<ArchiveRow | undefined> {
  if (tenantId) {
    return sql.get<ArchiveRow>(
      `SELECT * FROM filevora_archives WHERE id = ? AND tenant_id = ?`,
      [archiveId, tenantId],
    );
  }
  return sql.get<ArchiveRow>(`SELECT * FROM filevora_archives WHERE id = ?`, [
    archiveId,
  ]);
}

export function parseArchiveItems(json: string): ArchiveItem[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? (parsed as ArchiveItem[]) : [];
  } catch {
    return [];
  }
}

export function parseArchiveSkipped(json: string): ArchiveSkipped[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? (parsed as ArchiveSkipped[]) : [];
  } catch {
    return [];
  }
}

export async function touchArchiveRow(
  sql: Sql,
  archiveId: string,
): Promise<void> {
  await sql.run(`UPDATE filevora_archives SET updated_at = ? WHERE id = ?`, [
    nowIso(),
    archiveId,
  ]);
}

export async function updateArchiveRow(
  sql: Sql,
  archiveId: string,
  patch: {
    status?: ArchiveStatus;
    preparedKey?: string | null;
    expiresAt?: string;
    updatedAt?: string;
  },
): Promise<void> {
  const sets: string[] = ['updated_at = ?'];
  const params: unknown[] = [patch.updatedAt ?? nowIso()];
  if (patch.status !== undefined) {
    sets.push('status = ?');
    params.push(patch.status);
  }
  if (patch.preparedKey !== undefined) {
    sets.push('prepared_key = ?');
    params.push(patch.preparedKey);
  }
  if (patch.expiresAt !== undefined) {
    sets.push('expires_at = ?');
    params.push(patch.expiresAt);
  }
  params.push(archiveId);
  await sql.run(
    `UPDATE filevora_archives SET ${sets.join(', ')} WHERE id = ?`,
    params,
  );
}

export async function listExpiredArchives(
  sql: Sql,
  beforeIso: string,
  tenantId?: string,
): Promise<ArchiveRow[]> {
  if (tenantId) {
    return sql.all<ArchiveRow>(
      `SELECT * FROM filevora_archives
       WHERE tenant_id = ? AND expires_at < ?
         AND status IN ('preparing', 'ready', 'active')`,
      [tenantId, beforeIso],
    );
  }
  return sql.all<ArchiveRow>(
    `SELECT * FROM filevora_archives
     WHERE expires_at < ? AND status IN ('preparing', 'ready', 'active')`,
    [beforeIso],
  );
}
