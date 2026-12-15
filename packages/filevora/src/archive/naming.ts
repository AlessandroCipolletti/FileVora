import { extensionForMime } from '../ids.js';
import { kindFromMime } from '../server/asset-info.js';
import type { FileKind } from '../types/index.js';

export type ArchiveNamingMode = 'original' | 'id';
export type ArchiveFoldersMode = 'none' | 'kind' | 'date';

export interface ArchiveNameInput {
  fileId: string;
  originalFilename: string;
  mime?: string | null;
  /** ISO timestamp for `folders: 'date'`. */
  createdAt?: string;
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

const MAX_SEGMENT = 120;
const MAX_PATH = 240;

const FOLDER_BY_KIND: Record<FileKind, string> = {
  image: 'images',
  video: 'videos',
  audio: 'audio',
  pdf: 'documents',
  tabular: 'documents',
  other: 'files',
};

/** Strip zip-slip paths and unsafe segments. Safe for a single path component. */
export function sanitizeArchiveSegment(input: string): string {
  let cleaned = '';
  for (const char of input) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) continue;
    if ('<>:"|?*\\'.includes(char)) continue;
    cleaned += char;
  }
  cleaned = cleaned.replace(/\.\.+/g, '').replace(/\.+$/g, '').trim();
  if (cleaned.length === 0) return 'file';
  if (WINDOWS_RESERVED.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  const sliced = cleaned.slice(0, MAX_SEGMENT);
  return sliced.length > 0 ? sliced : 'file';
}

/**
 * Sanitize a full archive path (`images/foo.jpg`). Drops absolute prefixes,
 * `..`, and empty segments.
 */
function collapseDotSegments(parts: string[]): string[] {
  const stack: string[] = [];
  for (const part of parts) {
    if (part === '.' || part.length === 0) continue;
    if (part === '..') {
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  return stack;
}

export function sanitizeArchivePath(raw: string): string {
  const trimmed = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = trimmed
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const safe = collapseDotSegments(parts).map((part) =>
    sanitizeArchiveSegment(part),
  );
  let path = safe.join('/');
  if (path.length > MAX_PATH) {
    const last = safe.at(-1) ?? 'file';
    const headBudget = MAX_PATH - last.length - 1;
    const head = safe.slice(0, -1).join('/').slice(0, Math.max(0, headBudget));
    path = head.length > 0 ? `${head}/${last}` : last;
  }
  return path.length > 0 ? path : 'file';
}

/** When MIME disagrees with the filename extension, prefer MIME (text → `.txt`). */
export function archiveExtension(
  filename: string,
  mime?: string | null,
): string {
  const mimeExt = mime ? extensionForMime(mime) : 'bin';
  if (mime?.toLowerCase().startsWith('text/') || mime === 'application/json') {
    return 'txt';
  }
  const dot = filename.lastIndexOf('.');
  const fromName =
    dot > 0 ? filename.slice(dot + 1).replace(/[^a-zA-Z0-9]/g, '') : '';
  if (fromName.length > 0 && fromName.toLowerCase() === mimeExt.toLowerCase()) {
    return fromName.toLowerCase();
  }
  return mimeExt;
}

function folderPrefix(
  mode: ArchiveFoldersMode,
  mime: string | null | undefined,
  createdAt?: string,
): string {
  if (mode === 'none') return '';
  if (mode === 'kind') {
    const folder =
      mime?.toLowerCase().startsWith('text/') || mime === 'application/json'
        ? 'text'
        : FOLDER_BY_KIND[kindFromMime(mime)];
    return `${folder}/`;
  }
  const parsed = createdAt ? Date.parse(createdAt) : Number.NaN;
  const date = Number.isFinite(parsed) ? new Date(parsed) : new Date();
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${y}/${m}/`;
}

export function baseArchiveEntryName(
  input: ArchiveNameInput,
  naming: ArchiveNamingMode,
): string {
  const ext = archiveExtension(input.originalFilename, input.mime);
  if (naming === 'id') {
    return `${input.fileId}.${ext}`;
  }
  const leaf = sanitizeArchiveSegment(
    input.originalFilename.split(/[/\\]/).pop() ?? 'file',
  );
  const dot = leaf.lastIndexOf('.');
  const stem = dot > 0 ? leaf.slice(0, dot) : leaf;
  return `${stem}.${ext}`;
}

/** Build entry paths for a selection; caller should run `uniquifyArchiveNames`. */
export function buildArchiveEntryNames(
  items: ArchiveNameInput[],
  options: {
    naming?: ArchiveNamingMode;
    folders?: ArchiveFoldersMode;
  } = {},
): string[] {
  const naming = options.naming ?? 'original';
  const folders = options.folders ?? 'none';
  return items.map((item) => {
    const leaf = baseArchiveEntryName(item, naming);
    const prefix = folderPrefix(folders, item.mime ?? null, item.createdAt);
    return sanitizeArchivePath(`${prefix}${leaf}`);
  });
}

/** `photo.jpg`, `photo (2).jpg`, … preserving directory prefix when present. */
export function uniquifyArchiveNames(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((name) => uniquifyArchiveName(name, used));
}

export function uniquifyArchiveName(name: string, used: Set<string>): string {
  const safe = sanitizeArchivePath(name);
  if (!used.has(safe)) {
    used.add(safe);
    return safe;
  }
  const slash = safe.lastIndexOf('/');
  const dir = slash >= 0 ? `${safe.slice(0, slash + 1)}` : '';
  const leaf = slash >= 0 ? safe.slice(slash + 1) : safe;
  const dot = leaf.lastIndexOf('.');
  const base = dot > 0 ? leaf.slice(0, dot) : leaf;
  const ext = dot > 0 ? leaf.slice(dot) : '';
  for (let n = 2; ; n += 1) {
    const candidate = sanitizeArchivePath(`${dir}${base} (${n})${ext}`);
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}
