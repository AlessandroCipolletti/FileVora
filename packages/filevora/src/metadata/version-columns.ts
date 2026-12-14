/**
 * Tolerance for `filevora_asset_versions.metadata_json` (added in 1.4.0).
 *
 * A host that runs with `FILEVORA_AUTO_MIGRATE=false` can deploy 1.4.0 before it
 * runs `filevora migrate`. Reads of file versions must keep working on that
 * 1.3 schema, so readers select `NULL AS metadata_json` while the column is
 * missing. Only HLS needs the column: publishing a package fails with
 * `INVALID_CONFIG` until the migration ran.
 *
 * Detection uses the database catalog, never a failing query, so it is safe
 * inside a PostgreSQL transaction. A present column is cached for the life of
 * the connection; a missing one is checked again after `RECHECK_MS`, so a
 * migration run by another process is picked up without a restart.
 */
import type { Sql } from './sqlite.js';

const RECHECK_MS = 60_000;

type Entry =
  | { present: true }
  | { present: false; checkedAt: number }
  | { pending: Promise<boolean> };

const known = new WeakMap<Sql, Entry>();

/** Record what a migration on this connection established. */
export function markVersionMetadataColumn(sql: Sql, present = true): void {
  known.set(
    sql,
    present ? { present: true } : { present: false, checkedAt: Date.now() },
  );
}

/** Whether `filevora_asset_versions.metadata_json` exists on this connection's database. */
export async function hasVersionMetadataColumn(sql: Sql): Promise<boolean> {
  const entry = known.get(sql);
  if (entry && 'pending' in entry) return entry.pending;
  if (entry?.present) return true;
  if (entry && Date.now() - entry.checkedAt < RECHECK_MS) return false;
  const pending = detect(sql).then(
    (present) => {
      markVersionMetadataColumn(sql, present);
      return present;
    },
    (error: unknown) => {
      known.delete(sql);
      throw error;
    },
  );
  known.set(sql, { pending });
  return pending;
}

/**
 * Select-list expression for the versions' `metadata_json`: the column (with an
 * optional table qualifier) or `NULL AS metadata_json` when it is missing.
 */
export async function versionMetadataSelect(
  sql: Sql,
  qualifier?: string,
): Promise<string> {
  if (await hasVersionMetadataColumn(sql)) {
    return qualifier ? `${qualifier}.metadata_json` : 'metadata_json';
  }
  return 'NULL AS metadata_json';
}

async function detect(sql: Sql): Promise<boolean> {
  const statement =
    sql.dialect === 'postgres'
      ? `SELECT column_name AS name FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'filevora_asset_versions'
           AND column_name = 'metadata_json'`
      : sql.dialect === 'mysql'
        ? `SELECT COLUMN_NAME AS name FROM information_schema.columns
           WHERE table_schema = DATABASE() AND table_name = 'filevora_asset_versions'
             AND column_name = 'metadata_json'`
        : `SELECT name FROM pragma_table_info('filevora_asset_versions')
           WHERE name = 'metadata_json'`;
  const rows = await sql.all<{ name: string }>(statement);
  return rows.length > 0;
}
