/**
 * Ready images whose preset is configured for smart twins and that lack a
 * ready `${counterpart}-smart` version. Doctor uses this; it does not backfill.
 */
import type { Sql } from '../metadata/sqlite.js';

export async function countImagesMissingSmartVersions(
  sql: Sql,
  versions: Record<string, readonly string[]>,
): Promise<number> {
  const groups = Object.entries(versions).filter(
    ([, names]) => names.length > 0,
  );
  if (groups.length === 0) return 0;
  const params: unknown[] = [];
  const clauses = groups.map(([preset, names]) => {
    params.push(preset);
    const missing = names
      .map((name) => {
        params.push(`${name}-smart`);
        return `NOT EXISTS (
          SELECT 1 FROM filevora_asset_versions v
          WHERE v.file_id = a.id AND v.name = ? AND v.status = 'ready'
        )`;
      })
      .join(' OR ');
    return `(a.preset = ? AND (${missing}))`;
  });
  const rows = await sql.all<{ n: number | string }>(
    `SELECT COUNT(*) AS n FROM filevora_assets a
     WHERE a.deleted_at IS NULL
       AND a.trashed_at IS NULL
       AND a.processing_state = 'ready'
       AND a.detected_mime LIKE 'image/%'
       AND (${clauses.join(' OR ')})`,
    params,
  );
  return Number(rows[0]?.n ?? 0);
}
