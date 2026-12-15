import { nowIso } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import type { FileRecord } from '../types/index.js';
import {
  PLACEHOLDER_ALGORITHM_VERSION,
  type Placeholder,
  type PlaceholderPaletteEntry,
  type PlaceholderSource,
} from './types.js';

const PLACEHOLDER_SOURCES = new Set<PlaceholderSource>([
  'original',
  'poster',
  'pdf-page',
  'thumbnail',
  'variant',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePaletteEntry(value: unknown): PlaceholderPaletteEntry | null {
  if (!isRecord(value)) return null;
  if (typeof value.color !== 'string' || typeof value.weight !== 'number') {
    return null;
  }
  return { color: value.color, weight: value.weight };
}

/** Parse stored JSON; corrupt or unknown payloads become null (never throw). */
export function parsePlaceholderJson(
  raw: string | null | undefined,
): Placeholder | null {
  if (raw === null || raw === undefined || raw === '') return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return null;
    if (value.v !== PLACEHOLDER_ALGORITHM_VERSION) return null;
    if (
      typeof value.width !== 'number' ||
      typeof value.height !== 'number' ||
      typeof value.aspectRatio !== 'number' ||
      typeof value.source !== 'string' ||
      !PLACEHOLDER_SOURCES.has(value.source as PlaceholderSource)
    ) {
      return null;
    }
    const paletteRaw = value.palette;
    let palette: PlaceholderPaletteEntry[] | undefined;
    if (paletteRaw !== undefined) {
      if (!Array.isArray(paletteRaw)) return null;
      palette = [];
      for (const entry of paletteRaw) {
        const parsed = parsePaletteEntry(entry);
        if (!parsed) return null;
        palette.push(parsed);
      }
    }
    const placeholder: Placeholder = {
      v: PLACEHOLDER_ALGORITHM_VERSION,
      width: value.width,
      height: value.height,
      aspectRatio: value.aspectRatio,
      source: value.source as PlaceholderSource,
    };
    if (typeof value.thumbhash === 'string')
      placeholder.thumbhash = value.thumbhash;
    if (typeof value.blurhash === 'string')
      placeholder.blurhash = value.blurhash;
    if (typeof value.dominantColor === 'string') {
      placeholder.dominantColor = value.dominantColor;
    }
    if (typeof value.isDark === 'boolean') placeholder.isDark = value.isDark;
    if (typeof value.textColor === 'string')
      placeholder.textColor = value.textColor;
    if (palette?.length) placeholder.palette = palette;
    return placeholder;
  } catch {
    return null;
  }
}

export function serializePlaceholder(placeholder: Placeholder): string {
  return JSON.stringify(placeholder);
}

export async function getContentPlaceholder(
  sql: Sql,
  contentId: string,
): Promise<Placeholder | null> {
  const row = await sql.get<{ placeholder_json: string | null }>(
    'SELECT placeholder_json FROM filevora_contents WHERE id = ?',
    [contentId],
  );
  if (!row) return null;
  return parsePlaceholderJson(row.placeholder_json);
}

export async function setContentPlaceholder(
  sql: Sql,
  contentId: string,
  placeholder: Placeholder | null,
): Promise<void> {
  const now = nowIso();
  await sql.run(
    `UPDATE filevora_contents
     SET placeholder_json = ?, updated_at = ?
     WHERE id = ?`,
    [
      placeholder === null ? null : serializePlaceholder(placeholder),
      now,
      contentId,
    ],
  );
}

/** Attach content-level placeholder metadata to a mapped file record. */
export function toRecord(
  record: FileRecord,
  placeholder: Placeholder | null | undefined,
): FileRecord {
  if (placeholder === undefined) return record;
  return { ...record, placeholder };
}
