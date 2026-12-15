import type { ResolvedConfig } from '../config/load.js';
import type { Sql } from '../metadata/sqlite.js';
import {
  readProcessingProgress,
  recordProgressPlaceholder,
} from '../queue/processing-queue.js';
import { materialize, readAll } from '../storage/stage.js';
import { traceStep } from '../telemetry/index.js';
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
    return traceStep(
      'placeholder',
      'filevora.processing.placeholder',
      {},
      async () => {
        const ownedLocal = input.localPath
          ? null
          : await materialize(input.storage, input.file.original_object_key!);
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
                  ffmpeg:
                    input.paths?.ffmpeg ?? input.config.processing.ffmpegPath,
                  ffprobe:
                    input.paths?.ffprobe ?? input.config.processing.ffprobePath,
                  timeoutMs,
                }
              : {}),
          });
          if (placeholder) {
            await setContentPlaceholder(input.sql, contentId, placeholder);
            void recordProgressPlaceholder(input.file.id, placeholder).catch(
              () => undefined,
            );
          }
          return placeholder;
        } finally {
          ownedLocal?.cleanup();
        }
      },
    );
  } catch {
    return null;
  }
}

/**
 * Optional synchronous placeholder at upload verification for small images.
 * Never throws; failures return null and do not affect the upload.
 */
export async function tryInlineImagePlaceholder(input: {
  sql: Sql;
  storage: StorageDriver;
  config: Pick<ResolvedConfig, 'placeholders' | 'processing'>;
  file: PlaceholderFile;
  bytes: number;
}): Promise<Placeholder | null> {
  const settings = input.config.placeholders;
  if (!settings.enabled || settings.inlineMaxBytes === 0) return null;
  const mime = input.file.detected_mime;
  if (!mime?.startsWith('image/') || !input.file.original_object_key) {
    return null;
  }
  if (input.bytes > settings.inlineMaxBytes) return null;
  try {
    if (input.file.content_id) {
      const existing = await getContentPlaceholder(
        input.sql,
        input.file.content_id,
      );
      if (existing) return existing;
      const stored = await ensureContentPlaceholder({
        sql: input.sql,
        storage: input.storage,
        config: input.config,
        file: input.file,
      });
      if (stored) return stored;
    }
    return traceStep(
      'placeholder',
      'filevora.processing.placeholder',
      {},
      async () => {
        const owned = await materialize(
          input.storage,
          input.file.original_object_key!,
        );
        try {
          const computed = await computePlaceholder({
            placeholders: settings,
            maxPixels: input.config.processing.imageMaxPixels,
            mime,
            sourcePath: owned.path,
          });
          if (computed && input.file.content_id) {
            await setContentPlaceholder(
              input.sql,
              input.file.content_id,
              computed,
            );
          }
          return computed;
        } finally {
          await owned.cleanup();
        }
      },
    );
  } catch {
    return null;
  }
}

/** Placeholder for progress snapshots: Redis cache, then content row. */
export async function resolveSnapshotPlaceholder(
  sql: Sql,
  fileId: string,
): Promise<Placeholder | null | undefined> {
  const cached = await readProcessingProgress(fileId);
  if (cached.placeholder !== undefined) return cached.placeholder;
  const row = await sql.get<{ content_id: string | null }>(
    'SELECT content_id FROM files WHERE id = ?',
    [fileId],
  );
  if (!row?.content_id) return undefined;
  const stored = await getContentPlaceholder(sql, row.content_id);
  return stored ?? undefined;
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
