import type { Files } from 'filevora/server';
import { filesFromEnv } from '../../shared/env.ts';

let current: Files | undefined;

/** The process-wide Filevora instance. Create it once, not per request. */
export function getFiles(): Files {
  current ??= filesFromEnv();
  return current;
}

/** Replace the instance before the first request. The Node stand-in uses this for `--check`. */
export function setFiles(files: Files): void {
  current = files;
}
