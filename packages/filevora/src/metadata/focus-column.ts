/**
 * Tolerance for `filevora_assets.focus_json` (added in 1.13.0, ADR 0044).
 *
 * A host that runs with `FILEVORA_AUTO_MIGRATE=false` can deploy 1.13.0 before
 * it runs `filevora migrate`. Reads of a file must keep working on that 1.12
 * schema, so readers select `NULL AS focus_json` while the column is missing.
 * Writing a smart version still requires the version metadata column, which
 * step 04 already enforces.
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
export function markFocusJsonColumn(sql: Sql, present = true): void {
  known.set(
    sql,
    present ? { present: true } : { present: false, checkedAt: Date.now() },
  );
}

/** Whether `filevora_assets.focus_json` exists on this connection's database. */
export async function hasFocusJsonColumn(sql: Sql): Promise<boolean> {
  const entry = known.get(sql);
  if (entry && 'pending' in entry) return entry.pending;
  if (entry?.present) return true;
  if (entry && Date.now() - entry.checkedAt < RECHECK_MS) return false;
  const pending = detect(sql).then(
    (present) => {
      markFocusJsonColumn(sql, present);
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
 * Select-list expression for `focus_json`: the column or `NULL AS focus_json`
 * when it is missing. Reading is allowed before migrate.
 */
export async function focusJsonSelect(sql: Sql): Promise<string> {
  if (await hasFocusJsonColumn(sql)) return 'focus_json';
  return 'NULL AS focus_json';
}

/**
 * `SELECT *` when the column exists (it is already in the star list). When it
 * does not, `*, NULL AS focus_json` so a 1.12 database still serves `get`.
 */
export async function assetStarSelect(sql: Sql): Promise<string> {
  if (await hasFocusJsonColumn(sql)) return '*';
  return `*, ${await focusJsonSelect(sql)}`;
}

async function detect(sql: Sql): Promise<boolean> {
  const statement =
    sql.dialect === 'postgres'
      ? `SELECT column_name AS name FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'filevora_assets'
           AND column_name = 'focus_json'`
      : sql.dialect === 'mysql'
        ? `SELECT COLUMN_NAME AS name FROM information_schema.columns
           WHERE table_schema = DATABASE() AND table_name = 'filevora_assets'
             AND column_name = 'focus_json'`
        : `SELECT name FROM pragma_table_info('filevora_assets')
           WHERE name = 'focus_json'`;
  const rows = await sql.all<{ name: string }>(statement);
  return rows.length > 0;
}
