import { fail, isFileSdkError } from '../errors/error.js';

const MAX_NAME_LENGTH = 255;

function hasControlCharacter(name: string): boolean {
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Trim, then reject empty, longer than 255, ".", "..", slash, backslash,
 * and control characters. A dot inside the name (`report.pdf`) is valid.
 */
function assertDisplayName(
  raw: unknown,
  code: 'FOLDER_NAME_INVALID' | 'FILE_NAME_INVALID',
): string {
  if (typeof raw !== 'string') throw fail(code);
  const name = raw.trim();
  if (
    name.length === 0 ||
    name.length > MAX_NAME_LENGTH ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\') ||
    hasControlCharacter(name)
  ) {
    throw fail(code);
  }
  return name;
}

export function assertFolderName(raw: unknown): string {
  return assertDisplayName(raw, 'FOLDER_NAME_INVALID');
}

/** Same rules as a folder name. */
export function assertFileDisplayName(raw: unknown): string {
  return assertDisplayName(raw, 'FILE_NAME_INVALID');
}

/**
 * Name stored on an asset insert.
 * Trim. Empty or missing stores `fileId`. A non-empty name that fails
 * `assertFileDisplayName` throws `FILE_NAME_INVALID` and must not be
 * replaced with the id.
 */
export function displayNameForInsert(
  filename: string | null | undefined,
  fileId: string,
): string {
  if (typeof filename !== 'string') return fileId;
  const trimmed = filename.trim();
  if (trimmed.length === 0) return fileId;
  return assertFileDisplayName(trimmed);
}

/**
 * Display name for an ingest path that already sanitizes `original_name`.
 * A blank raw name stores `fileId`. A raw name that fails the public
 * rules uses `storedName` when that name is legal, and throws
 * `FILE_NAME_INVALID` when it is not. The id is never a stand-in for an
 * invalid non-empty name.
 */
export function storedDisplayName(
  raw: string | null | undefined,
  storedName: string,
  fileId: string,
): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return displayNameForInsert(undefined, fileId);
  }
  try {
    return displayNameForInsert(raw, fileId);
  } catch (error) {
    if (!isFileSdkError(error) || error.code !== 'FILE_NAME_INVALID') {
      throw error;
    }
    return displayNameForInsert(storedName, fileId);
  }
}
