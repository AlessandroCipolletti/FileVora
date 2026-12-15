import type { ResolvedConfig } from '../config/load.js';
import type { Sql } from '../metadata/sqlite.js';
import { NOT_TOMBSTONE_PREDICATE } from '../server/live-file.js';
import { materialize, readAll } from '../storage/stage.js';
import type { StorageDriver } from '../types/index.js';
import {
  computePlaceholder,
  computePlaceholderFromExistingImage,
} from './compute.js';
import { getContentPlaceholder, setContentPlaceholder } from './store.js';
import type { Placeholder, PlaceholderSource } from './types.js';
import type { PlaceholderFile } from './step.js';

const VARIANT_BY_KIND: Record<'image' | 'video' | 'pdf', string> = {
  image: 'thumbnail',
  video: 'poster',
  pdf: 'page-1',
};

export type PlaceholderBackfillKind = 'image' | 'video' | 'pdf';

export function placeholderKindFromMime(
  mime: string | null | undefined,
): PlaceholderBackfillKind | null {
  if (!mime) return null;
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime === 'application/pdf') return 'pdf';
  return null;
}

export function parsePlaceholderKinds(
  raw: string | undefined,
): PlaceholderBackfillKind[] {
  if (!raw || !raw.trim()) return ['image', 'video'];
  const kinds = new Set<PlaceholderBackfillKind>();
  for (const part of raw.split(',')) {
    const token = part.trim().toLowerCase();
    if (token === 'image' || token === 'video' || token === 'pdf') {
      kinds.add(token);
    }
  }
  return kinds.size > 0 ? [...kinds] : ['image', 'video'];
}

function kindMimeSql(kinds: readonly PlaceholderBackfillKind[]): string {
  const clauses: string[] = [];
  if (kinds.includes('image')) clauses.push(`detected_mime LIKE 'image/%'`);
  if (kinds.includes('video')) clauses.push(`detected_mime LIKE 'video/%'`);
  if (kinds.includes('pdf')) clauses.push(`detected_mime = 'application/pdf'`);
  return clauses.length > 0 ? `(${clauses.join(' OR ')})` : '(0=1)';
}

type VariantRow = {
  storage_key: string;
  width: number | null;
  height: number | null;
  name: string;
};

async function findBackfillVariant(
  sql: Sql,
  fileId: string,
  kind: PlaceholderBackfillKind,
): Promise<{
  storageKey: string;
  source: PlaceholderSource;
  width: number | null;
  height: number | null;
} | null> {
  const preferred = VARIANT_BY_KIND[kind];
  const row = await sql.get<VariantRow>(
    `SELECT storage_key, width, height, name FROM variants
     WHERE file_id = ? AND status = 'ready' AND name = ?
     ORDER BY bytes ASC LIMIT 1`,
    [fileId, preferred],
  );
  if (!row?.storage_key) return null;
  const source: PlaceholderSource =
    kind === 'image' ? 'thumbnail' : kind === 'video' ? 'poster' : 'pdf-page';
  return {
    storageKey: row.storage_key,
    source,
    width: row.width,
    height: row.height,
  };
}

export async function representativeFile(
  sql: Sql,
  contentId: string,
): Promise<PlaceholderFile | null> {
  const row = await sql.get<{
    id: string;
    tenant_id: string;
    detected_mime: string | null;
    original_object_key: string | null;
    content_id: string | null;
    processing_state: string;
  }>(
    `SELECT id, tenant_id, detected_mime, original_object_key, content_id,
            processing_state
     FROM files
     WHERE content_id = ? AND ${NOT_TOMBSTONE_PREDICATE}
       AND processing_state IN ('ready', 'partially_ready', 'failed')
     ORDER BY created_at ASC, id ASC LIMIT 1`,
    [contentId],
  );
  if (!row?.original_object_key) return null;
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    detected_mime: row.detected_mime,
    original_object_key: row.original_object_key,
    content_id: row.content_id,
  };
}

/**
 * Compute placeholder for one file, preferring thumbnail / poster variants.
 * Idempotent when content already has placeholder_json.
 */
export async function backfillPlaceholderForFile(input: {
  sql: Sql;
  storage: StorageDriver;
  config: Pick<ResolvedConfig, 'placeholders' | 'processing'>;
  file: PlaceholderFile;
  paths?: { ffmpeg: string; ffprobe: string };
  timeoutMs?: number;
}): Promise<Placeholder | null> {
  if (!input.config.placeholders.enabled) return null;
  const contentId = input.file.content_id;
  if (!contentId || !input.file.original_object_key) return null;
  const existing = await getContentPlaceholder(input.sql, contentId);
  if (existing) return existing;
  const kind = placeholderKindFromMime(input.file.detected_mime);
  if (!kind) return null;
  if (kind === 'pdf' && input.config.placeholders.pdf === 'off') return null;

  const variant = await findBackfillVariant(input.sql, input.file.id, kind);
  const timeoutMs = input.timeoutMs ?? 120_000;

  if (variant) {
    try {
      const owned = await materialize(input.storage, variant.storageKey);
      try {
        const placeholder = await computePlaceholderFromExistingImage({
          placeholders: input.config.placeholders,
          maxPixels: input.config.processing.imageMaxPixels,
          sourcePath: owned.path,
          source: variant.source,
          displayWidth: variant.width,
          displayHeight: variant.height,
        });
        if (placeholder) {
          await setContentPlaceholder(input.sql, contentId, placeholder);
        }
        return placeholder;
      } finally {
        owned.cleanup();
      }
    } catch {
      // fall through to original
    }
  }

  const mime = input.file.detected_mime;
  if (
    mime?.startsWith('image/') ||
    mime?.startsWith('video/') ||
    mime === 'application/pdf'
  ) {
    let existingPage1Png: Buffer | null = null;
    if (mime === 'application/pdf') {
      const page1 = await findBackfillVariant(input.sql, input.file.id, 'pdf');
      if (page1) {
        try {
          existingPage1Png = Buffer.from(
            await readAll(await input.storage.getObject(page1.storageKey)),
          );
        } catch {
          existingPage1Png = null;
        }
      }
    }
    const owned = await materialize(
      input.storage,
      input.file.original_object_key,
    );
    try {
      const placeholder = await computePlaceholder({
        placeholders: input.config.placeholders,
        maxPixels: input.config.processing.imageMaxPixels,
        mime,
        sourcePath: owned.path,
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
      owned.cleanup();
    }
  }
  return null;
}

export interface PlaceholderMissingCounts {
  image: number;
  video: number;
  pdf: number;
  total: number;
}

export async function countMissingPlaceholders(
  sql: Sql,
  input: { tenantId?: string; kinds?: readonly PlaceholderBackfillKind[] } = {},
): Promise<PlaceholderMissingCounts> {
  const kinds = input.kinds ?? ['image', 'video', 'pdf'];
  const params: unknown[] = [];
  let tenantFilter = '';
  if (input.tenantId) {
    tenantFilter = ' AND tenant_id = ?';
    params.push(input.tenantId);
  }
  const mimeFilter = kindMimeSql(kinds);
  const rows = await sql.all<{ kind: string; n: number }>(
    `SELECT
       CASE
         WHEN detected_mime LIKE 'image/%' THEN 'image'
         WHEN detected_mime LIKE 'video/%' THEN 'video'
         WHEN detected_mime = 'application/pdf' THEN 'pdf'
         ELSE 'other'
       END AS kind,
       COUNT(*) AS n
     FROM filevora_contents
     WHERE (placeholder_json IS NULL OR placeholder_json = '')
       AND ${mimeFilter}
       ${tenantFilter}
     GROUP BY kind`,
    params,
  );
  const counts: PlaceholderMissingCounts = {
    image: 0,
    video: 0,
    pdf: 0,
    total: 0,
  };
  for (const row of rows) {
    const n = Number(row.n);
    if (row.kind === 'image') counts.image = n;
    else if (row.kind === 'video') counts.video = n;
    else if (row.kind === 'pdf') counts.pdf = n;
    counts.total += n;
  }
  return counts;
}
