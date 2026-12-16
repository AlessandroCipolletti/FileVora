/**
 * Maps a missing relative `.js` import onto the sibling `.ts` file.
 *
 * `node --experimental-strip-types` runs the bench `.ts` entry and can import
 * another `.ts` file. It does not rewrite the `.js` specifiers the smart-crop
 * sources use (the extension Vite emits). On Node 26, importing `analyze.ts`
 * fails with ERR_MODULE_NOT_FOUND for `sharp-shared.js` even though
 * `sharp-shared.ts` is beside it. This hook is that workaround. The bench is
 * not a Vite entry, so this file is not rewritten into an inlined asset.
 */
import { existsSync } from 'node:fs';
import { register, registerHooks } from 'node:module';
import { URL, fileURLToPath } from 'node:url';

/**
 * @param {string} specifier
 * @param {{ parentURL?: string }} context
 * @param {(specifier: string, context: { parentURL?: string }) => Promise<{ url: string }> | { url: string }} nextResolve
 */
export function resolve(specifier, context, nextResolve) {
  if (
    !specifier.endsWith('.js') ||
    (!specifier.startsWith('./') && !specifier.startsWith('../')) ||
    !context.parentURL
  ) {
    return nextResolve(specifier, context);
  }
  const jsUrl = new URL(specifier, context.parentURL);
  const tsUrl = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL);
  if (!existsSync(fileURLToPath(jsUrl)) && existsSync(fileURLToPath(tsUrl))) {
    return nextResolve(tsUrl.href, context);
  }
  return nextResolve(specifier, context);
}

let installed = false;

/** Install the resolver once. Later calls do nothing. */
export function installSourceResolver() {
  if (installed) return;
  installed = true;
  if (typeof registerHooks === 'function') {
    registerHooks({ resolve });
    return;
  }
  // Node 22.13 and 22.14 have `module.register` and not `registerHooks`.
  // Register this file by its own URL so the hook stays a real module.
  register(import.meta.url);
}
