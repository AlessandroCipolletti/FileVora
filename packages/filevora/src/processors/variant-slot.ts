import type { Sql } from '../metadata/sqlite.js';

/**
 * Prepare a variant slot for a write.
 *
 * `onlyFailed` (default true) keeps a `ready` row and replaces any other status.
 * `onlyFailed: false` replaces a ready row too, so a full reprocess can overwrite.
 * The unique index on (file, name, recipe, version) requires the old row to be
 * removed before insert.
 *
 * Returns false when the caller should skip the write.
 */
export async function claimVariantWrite(
  sql: Sql,
  input: {
    fileId: string;
    name: string;
    recipeId: string;
    recipeVersion?: number;
    onlyFailed?: boolean;
  },
): Promise<boolean> {
  const recipeVersion = input.recipeVersion ?? 1;
  const onlyFailed = input.onlyFailed !== false;
  const existing = await sql.get<{ id: string; status: string }>(
    `SELECT id, status FROM variants WHERE file_id = ? AND name = ? AND recipe_id = ? AND recipe_version = ?`,
    [input.fileId, input.name, input.recipeId, recipeVersion],
  );
  if (!existing) return true;
  if (onlyFailed && existing.status === 'ready') return false;
  await sql.run(`DELETE FROM variants WHERE id = ?`, [existing.id]);
  return true;
}
