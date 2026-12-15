import { fail } from '../errors/error.js';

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

/** Same rules as a folder name. Step 04 writes it onto `display_name`. */
export function assertFileDisplayName(raw: unknown): string {
  return assertDisplayName(raw, 'FILE_NAME_INVALID');
}
