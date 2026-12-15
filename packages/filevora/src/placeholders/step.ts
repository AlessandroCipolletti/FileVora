import type { ResolvedConfig } from '../config/load.js';
import type { Sql } from '../metadata/sqlite.js';
import { materialize, readAll } from '../storage/stage.js';
import type { StorageDriver } from '../types/index.js';
import { computePlaceholder } from './compute.js';
import { getContentPlaceholder, setContentPlaceholder } from './store.js';
import type { Placeholder } from './types.js';

export type PlaceholderFile = {
  id: string;
  tenant_id: string;
  detected_mime: string | null;
  original_object_key: string | null;
  content_id?: string | null;
};

/**
 * First processing step: compute placeholder metadata and store it on the
 * content row when `content_id` is set. Failures leave `placeholder` unset.
 */
export async function ensureContentPlaceholder(input: {
  sql: Sql;
  storage: StorageDriver;
  config: Pick<ResolvedConfig, 'placeholders' | 'processing'>;
  file: PlaceholderFile;
  paths?: { ffmpeg: string; ffprobe: string };
  timeoutMs?: number;
  localPath?: string;
}): Promise<Placeholder | null> {
  if (!input.config.placeholders.enabled) return null;
  const contentId = input.file.content_id;
  if (!contentId || !input.file.original_object_key) return null;
  try {
    const existing = await getContentPlaceholder(input.sql, contentId);
    if (existing) return existing;
    const mime = input.file.detected_mime;
    if (
      !mime?.startsWith('image/') &&
      !mime?.startsWith('video/') &&
      mime !== 'application/pdf'
    ) {
      return null;
    }
    const ownedLocal = input.localPath
      ? null
      : await materialize(input.storage, input.file.original_object_key);
    const sourcePath = input.localPath ?? ownedLocal!.path;
    const timeoutMs = input.timeoutMs ?? 120_000;
    const existingPage1Png = await loadPage1Png(
      input.sql,
      input.storage,
      input.file.id,
    );
    try {
      const placeholder = await computePlaceholder({
        placeholders: input.config.placeholders,
        maxPixels: input.config.processing.imageMaxPixels,
        mime,
        sourcePath,
        existingPage1Png,
        ...(mime.startsWith('video/')
          ? {
              ffmpeg: input.paths?.ffmpeg ?? input.config.processing.ffmpegPath,
              ffprobe:
                input.paths?.ffprobe ?? input.config.processing.ffprobePath,
              timeoutMs,
            }
          : {}),
      });
      if (placeholder) {
        await setContentPlaceholder(input.sql, contentId, placeholder);
      }
      return placeholder;
    } finally {
      ownedLocal?.cleanup();
    }
  } catch {
    return null;
  }
}

async function loadPage1Png(
  sql: Sql,
  storage: StorageDriver,
  fileId: string,
): Promise<Buffer | null> {
  const row = await sql.get<{ storage_key: string | null }>(
    `SELECT storage_key FROM variants
     WHERE file_id = ? AND name = 'page-1' AND status = 'ready'
     ORDER BY created_at DESC LIMIT 1`,
    [fileId],
  );
  if (!row?.storage_key) return null;
  try {
    return Buffer.from(await readAll(await storage.getObject(row.storage_key)));
  } catch {
    return null;
  }
}
