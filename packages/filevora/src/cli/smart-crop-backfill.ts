/**
 * Smart-crop backfill. Image files in id order. A file that already has ready
 * smart rows for the current recipe is skipped, so a later invocation continues
 * after the last id and a finished library is a no-op.
 *
 * Source bytes: a ready non-smart raster whose long side is at least the
 * largest configured counterpart max, or at least 90% of the original long
 * side when that size is already known (an `_original` row). Otherwise the
 * original. The normalized box is relative to the image that was read, so a
 * large enough HD stand-in is cropped instead of a multi-hundred-megapixel
 * original. An empty storage key is never passed to object storage.
 */
import type { ResolvedConfig } from '../config/load.js';
import { focusJsonSelect } from '../metadata/focus-column.js';
import { openBackend } from '../metadata/backend.js';
import type { Sql } from '../metadata/sqlite.js';
import { materialize, openStorage } from '../storage/stage.js';
import { smartCropRunOptions } from '../smart-crop/config.js';
import { readManualFocus } from '../smart-crop/metadata.js';
import {
  largestCounterpartMax,
  publishSmartCropOnly,
} from '../smart-crop/only.js';
import {
  SMART_CROP_RECIPE_VERSION,
  smartCropRecipeId,
} from '../smart-crop/recipe.js';
import { smartCropRecipeDetectors } from '../smart-crop/run.js';

const BATCH = 50;
const RATE_LIMIT_MS = 20;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface ImageRow {
  id: string;
  tenant_id: string;
  detected_mime: string | null;
  original_object_key: string | null;
  content_id: string | null;
  preset: string | null;
  focus_json: string | null;
}

interface RasterRow {
  name: string;
  storage_key: string;
  width: number | null;
  height: number | null;
  mime: string;
}

export interface SmartCropBackfillReport {
  ok: true;
  dryRun: boolean;
  scanned: number;
  candidates: number;
  skipped: number;
  filled: number;
  failed: number;
  resumeAfter?: string;
  tenantId?: string;
}

function recipeFor(
  config: ResolvedConfig,
  preset: string,
  focus: { x: number; y: number } | null,
): string {
  const options = smartCropRunOptions(
    config.smartCrop,
    preset,
    config.descriptions.enabled,
  );
  const chain = options ? smartCropRecipeDetectors(options) : ['attention'];
  return smartCropRecipeId(
    {
      ratioSet: config.smartCrop.ratioSet,
      minTrim: config.smartCrop.minTrim,
      detectors: focus ? ['manual'] : chain,
    },
    focus ?? undefined,
  );
}

async function loadImageBatch(
  sql: Sql,
  input: {
    tenantId?: string;
    cursorId: string;
    limit: number;
    focusSql: string;
  },
): Promise<ImageRow[]> {
  const params: unknown[] = [];
  let tenantFilter = '';
  if (input.tenantId) {
    params.push(input.tenantId);
    tenantFilter = ' AND tenant_id = ?';
  }
  params.push(input.cursorId, input.limit);
  return sql.all<ImageRow>(
    `SELECT id, tenant_id, detected_mime, original_object_key, content_id, preset,
            ${input.focusSql}
     FROM files
     WHERE detected_mime LIKE 'image/%'
       AND deleted_at IS NULL
       AND trashed_at IS NULL
       AND upload_state = 'verified'
       ${tenantFilter}
       AND id > ?
     ORDER BY id ASC
     LIMIT ?`,
    params,
  );
}

async function readyForRecipe(
  sql: Sql,
  fileId: string,
  names: readonly string[],
  recipeId: string,
): Promise<boolean> {
  if (names.length === 0) return true;
  for (const name of names) {
    const row = await sql.get<{ id: string }>(
      `SELECT id FROM variants
       WHERE file_id = ? AND name = ? AND recipe_id = ? AND recipe_version = ?
         AND status = 'ready' AND storage_key <> ''`,
      [fileId, `${name}-smart`, recipeId, SMART_CROP_RECIPE_VERSION],
    );
    if (!row) return false;
  }
  return true;
}

function longSide(width: number | null, height: number | null): number {
  if (!width || !height || width <= 0 || height <= 0) return 0;
  return Math.max(width, height);
}

/**
 * HD (or hd) when it is large enough, else the largest other non-smart raster
 * that qualifies, else the original key, else the best remaining raster.
 * Returns null when nothing can be read.
 */
async function chooseSourceKey(
  sql: Sql,
  file: ImageRow,
  threshold: number,
): Promise<string | null> {
  const rows = await sql.all<RasterRow>(
    `SELECT name, storage_key, width, height, mime FROM variants
     WHERE file_id = ? AND status = 'ready'`,
    [file.id],
  );
  const rasters = rows.filter(
    (row) =>
      row.storage_key.length > 0 &&
      !row.name.endsWith('-smart') &&
      row.mime.startsWith('image/') &&
      longSide(row.width, row.height) > 0,
  );
  const original = rasters.find((row) => row.name === '_original');
  const originalLong = original ? longSide(original.width, original.height) : 0;
  const qualifies = (row: RasterRow): boolean => {
    const side = longSide(row.width, row.height);
    if (threshold > 0 && side >= threshold) return true;
    return originalLong > 0 && side >= originalLong * 0.9;
  };
  const ranked = rasters
    .filter((row) => row.name !== '_original' && qualifies(row))
    .sort((a, b) => longSide(b.width, b.height) - longSide(a.width, a.height));
  const preferred =
    ranked.find((row) => row.name === 'HD' || row.name === 'hd') ?? ranked[0];
  if (preferred) return preferred.storage_key;
  if (file.original_object_key) return file.original_object_key;
  const fallback = rasters.sort(
    (a, b) => longSide(b.width, b.height) - longSide(a.width, a.height),
  )[0];
  return fallback?.storage_key ?? null;
}

export async function runSmartCropBackfill(
  config: ResolvedConfig,
  input: {
    tenantId?: string;
    dryRun?: boolean;
    limit?: number;
    onProgress?: (line: string) => void;
  } = {},
): Promise<SmartCropBackfillReport> {
  const dryRun = input.dryRun === true;
  const maxItems =
    input.limit !== undefined && Number.isFinite(input.limit) && input.limit > 0
      ? Math.floor(input.limit)
      : undefined;
  const report: SmartCropBackfillReport = {
    ok: true,
    dryRun,
    scanned: 0,
    candidates: 0,
    skipped: 0,
    filled: 0,
    failed: 0,
    ...(input.tenantId ? { tenantId: input.tenantId } : {}),
  };
  if (!config.smartCrop.enabled) {
    input.onProgress?.('Smart crop is off. Nothing was written.');
    return report;
  }

  const sql = await openBackend(config);
  const storage = await openStorage(config.storage);
  const focusSql = await focusJsonSelect(sql);
  let cursorId = '';
  try {
    let remaining = maxItems;
    for (;;) {
      if (remaining !== undefined && remaining <= 0) break;
      const rows = await loadImageBatch(sql, {
        tenantId: input.tenantId,
        cursorId,
        limit: BATCH,
        focusSql,
      });
      if (rows.length === 0) break;
      let stop = false;
      for (const row of rows) {
        cursorId = row.id;
        report.resumeAfter = cursorId;
        report.scanned += 1;
        const preset = row.preset || config.defaults.preset || 'web-optimized';
        const options = smartCropRunOptions(
          config.smartCrop,
          preset,
          config.descriptions.enabled,
        );
        const names = options?.versions ?? [];
        const focus = readManualFocus(row.focus_json);
        const recipeId = recipeFor(config, preset, focus);
        if (
          names.length === 0 ||
          (await readyForRecipe(sql, row.id, names, recipeId))
        ) {
          report.skipped += 1;
          continue;
        }
        report.candidates += 1;
        if (remaining !== undefined) remaining -= 1;
        if (dryRun) {
          if (remaining !== undefined && remaining <= 0) {
            stop = true;
            break;
          }
          continue;
        }
        const key = await chooseSourceKey(
          sql,
          row,
          largestCounterpartMax(names, config.defaults.thumbnailWidth),
        );
        if (!key) {
          report.failed += 1;
          continue;
        }
        const owned = await materialize(storage, key);
        try {
          const namesWritten = await publishSmartCropOnly({
            sql,
            storage,
            config,
            file: row,
            onlyFailed: true,
            inputPath: owned.path,
          });
          if (namesWritten.length > 0) report.filled += 1;
          else report.failed += 1;
        } catch {
          report.failed += 1;
        } finally {
          await owned.cleanup();
        }
        await sleep(RATE_LIMIT_MS);
        if (remaining !== undefined && remaining <= 0) {
          stop = true;
          break;
        }
      }
      if (stop || rows.length < BATCH) break;
    }
    input.onProgress?.(
      dryRun
        ? `Dry run: ${report.candidates} image file(s) would be backfilled.`
        : `Backfill finished: ${report.filled} filled, ${report.failed} failed.`,
    );
    return report;
  } finally {
    await storage.close?.();
    await sql.close();
  }
}
