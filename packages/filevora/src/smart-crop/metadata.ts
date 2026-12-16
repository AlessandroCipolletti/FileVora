/**
 * Public crop metadata stored as `metadata_json.crop`, and the manual
 * point stored in `filevora_assets.focus_json`. A bad payload is omitted.
 */
import type { SmartCropFocusSource, SmartCropMetadata } from './types.js';

const RATIOS = new Set(['16:9', '9:16', '1:1', '4:3', '3:4']);

const SOURCES = new Set<SmartCropFocusSource>([
  'smartcrop',
  'attention',
  'entropy',
  'faces',
  'descriptions',
  'host',
  'manual',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function unit(value: unknown): value is number {
  return finite(value) && value >= 0 && value <= 1;
}

function parseObject(
  raw: string | null | undefined,
): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isCrop(value: unknown): value is SmartCropMetadata {
  if (!isRecord(value)) return false;
  if (value.v !== 1) return false;
  if (typeof value.ratio !== 'string' || !RATIOS.has(value.ratio)) return false;
  if (!isRecord(value.box)) return false;
  if (
    !finite(value.box.x) ||
    !finite(value.box.y) ||
    !finite(value.box.width) ||
    !finite(value.box.height)
  ) {
    return false;
  }
  if (!isRecord(value.focus)) return false;
  if (!finite(value.focus.x) || !finite(value.focus.y)) return false;
  if (
    typeof value.focus.source !== 'string' ||
    !SOURCES.has(value.focus.source as SmartCropFocusSource)
  ) {
    return false;
  }
  if (!finite(value.trimmedArea)) return false;
  return true;
}

/** `metadata_json.crop` on a smart version. Malformed JSON is omitted. */
export function readVersionCrop(
  raw: string | null | undefined,
): SmartCropMetadata | undefined {
  const record = parseObject(raw);
  if (!record || !isCrop(record.crop)) return undefined;
  return record.crop;
}

/** `metadata_json.cropError.code` on a failed smart version. */
export function readVersionCropErrorCode(
  raw: string | null | undefined,
): string | undefined {
  const record = parseObject(raw);
  if (!record || !isRecord(record.cropError)) return undefined;
  const code = record.cropError.code;
  if (typeof code !== 'string' || code.length === 0) return undefined;
  return code;
}

/**
 * Manual point in `focus_json`. `source` may be omitted; any other source
 * is not a manual point. A parse failure returns null and does not throw.
 */
export function readManualFocus(
  raw: string | null | undefined,
): { x: number; y: number } | null {
  const record = parseObject(raw);
  if (!record) return null;
  if (record.source !== undefined && record.source !== 'manual') return null;
  if (!unit(record.x) || !unit(record.y)) return null;
  return { x: record.x, y: record.y };
}
