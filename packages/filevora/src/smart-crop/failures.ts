/**
 * A failed smart version. No object is stored: `storage_key` is empty, so
 * callers must not pass it to `getObject`.
 */
import { createId, nowIso, sha256 } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import { claimVariantWrite } from '../processors/variant-slot.js';

export const SMART_CROP_FAILED_CODE = 'SMART_CROP_FAILED';

/** Short and free of coordinates. Detector text is not copied in. */
export const SMART_CROP_FAILED_MESSAGE = 'Smart crop failed.';

export async function insertFailedSmartVariant(
  sql: Sql,
  input: {
    fileId: string;
    name: string;
    recipeId: string;
    recipeVersion: number;
    mime: string;
    onlyFailed?: boolean;
  },
): Promise<void> {
  const claimed = await claimVariantWrite(sql, {
    fileId: input.fileId,
    name: input.name,
    recipeId: input.recipeId,
    recipeVersion: input.recipeVersion,
    onlyFailed: input.onlyFailed,
  });
  if (!claimed) return;
  const metadata = JSON.stringify({
    cropError: {
      code: SMART_CROP_FAILED_CODE,
      message: SMART_CROP_FAILED_MESSAGE,
    },
  });
  await sql.run(
    `INSERT INTO variants (
      id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, width, height,
      duration_ms, checksum, status, created_at, metadata_json, content_version_id
    ) VALUES (?, ?, ?, ?, ?, '', ?, 0, NULL, NULL, NULL, ?, 'failed', ?, ?, NULL)`,
    [
      createId('variant'),
      input.fileId,
      input.name,
      input.recipeId,
      input.recipeVersion,
      input.mime,
      sha256(new Uint8Array()),
      nowIso(),
      metadata,
    ],
  );
}
