/**
 * Tolerance for `filevora_assets.description_subject_json` (1.13.0, ADR 0044).
 *
 * A host can run before `filevora migrate`. Reading a missing column is a miss
 * (the local focus chain runs). Detection uses the catalog, never a failing
 * query, so it is safe inside a PostgreSQL transaction.
 */
import type { Sql } from './sqlite.js';

const RECHECK_MS = 60_000;

type Entry =
  | { present: true }
  | { present: false; checkedAt: number }
  | { pending: Promise<boolean> };

const known = new WeakMap<Sql, Entry>();

function markDescriptionSubjectColumn(sql: Sql, present = true): void {
  known.set(
    sql,
    present ? { present: true } : { present: false, checkedAt: Date.now() },
  );
}

/** Whether `filevora_assets.description_subject_json` exists. */
export async function hasDescriptionSubjectColumn(sql: Sql): Promise<boolean> {
  const entry = known.get(sql);
  if (entry && 'pending' in entry) return entry.pending;
  if (entry?.present) return true;
  if (entry && Date.now() - entry.checkedAt < RECHECK_MS) return false;
  const pending = detect(sql).then(
    (present) => {
      markDescriptionSubjectColumn(sql, present);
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

async function detect(sql: Sql): Promise<boolean> {
  const statement =
    sql.dialect === 'postgres'
      ? `SELECT column_name AS name FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'filevora_assets'
           AND column_name = 'description_subject_json'`
      : sql.dialect === 'mysql'
        ? `SELECT COLUMN_NAME AS name FROM information_schema.columns
           WHERE table_schema = DATABASE() AND table_name = 'filevora_assets'
             AND column_name = 'description_subject_json'`
        : `SELECT name FROM pragma_table_info('filevora_assets')
           WHERE name = 'description_subject_json'`;
  const rows = await sql.all<{ name: string }>(statement);
  return rows.length > 0;
}
