import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { redactString } from '../redact.js';

/**
 * Worker telemetry setup module (ADR 0037 D9, experimental). The host's setup
 * module registers its OpenTelemetry SDK; it must run before any Filevora or
 * instrumented module is imported. `bin/filevora.js` calls
 * `preloadTelemetrySetup` before it loads the CLI, and the embedded worker
 * supervisor passes `resolveSetupModule(...)` to the child with `--import`.
 *
 * This module imports only `node:*` and the dependency-free redaction helper,
 * so loading it never pulls in Filevora's own graph (ioredis, database
 * drivers, the telemetry facade).
 */

const SETUP_FLAG = '--telemetry-setup';
const LOAD_TIMEOUT_MS = 30_000;

/** File name only: full paths can carry user names, so they are never echoed. */
function shownName(file: string): string {
  return path.basename(file) || 'module';
}

/**
 * Absolute paths and `file:` URLs inside an error message: POSIX
 * (`/home/me/app/otel.mjs`), Windows drive (`C:\Users\me\otel.mjs`), UNC
 * (`\\server\share\me\otel.mjs`), and `file:` URLs with or without a host,
 * e.g. Node's `Cannot find package 'x' imported from /home/me/app/otel.mjs`.
 * Group 1 is the last segment. Relative paths and other `scheme://host/path`
 * URLs do not match.
 */
const ABSOLUTE_PATH =
  /(?:file:\/\/[^\\/\s'"`()<>,;]*|(?<![\w:/\\.~-]))(?:\/?[A-Za-z]:[\\/]|\\\\|[\\/])(?:[^\\/\s'"`()<>,;]+[\\/])*([^\\/\s'"`()<>,;]+)/g;

/** A setup module's error message without full paths or credentials, bounded. */
function shownReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactString(message.replace(ABSOLUTE_PATH, '$1'));
}

/**
 * Resolve a telemetry setup module spec to a `file:` URL. Relative paths
 * resolve against `cwd`. Bare package specifiers are not supported.
 */
export function resolveSetupModule(spec: string, cwd = process.cwd()): string {
  const value = spec.trim();
  let file: string;
  if (value.startsWith('file:')) {
    try {
      file = fileURLToPath(value);
    } catch {
      throw new Error('--telemetry-setup must be a path or file URL');
    }
  } else if (path.isAbsolute(value)) {
    file = value;
  } else if (
    value.startsWith('.') ||
    value.includes('/') ||
    value.includes(path.sep)
  ) {
    file = path.resolve(cwd, value);
  } else {
    throw new Error('--telemetry-setup must be a path or file URL');
  }
  if (!existsSync(file)) {
    throw new Error(`Telemetry setup module not found: ${shownName(file)}`);
  }
  return pathToFileURL(file).href;
}

/** `--telemetry-setup=x` or `--telemetry-setup x`; undefined when absent. */
function setupFlag(argv: string[]): string | undefined {
  const prefixed = `${SETUP_FLAG}=`;
  const inline = argv.find((arg) => arg.startsWith(prefixed));
  if (inline !== undefined) return inline.slice(prefixed.length);
  const index = argv.indexOf(SETUP_FLAG);
  if (index === -1) return undefined;
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('--')) {
    throw new Error(`${SETUP_FLAG} needs a module path`);
  }
  return next;
}

/**
 * For `filevora worker`: read `--telemetry-setup` (wins) or
 * `FILEVORA_TELEMETRY_SETUP` and import it. Does nothing for other commands,
 * for `--help`, or when neither is set. Errors propagate: a setup module that
 * is missing or throws must never start a worker without telemetry silently.
 */
export async function preloadTelemetrySetup(
  argv: string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (argv[0] !== 'worker' || argv.includes('--help')) return;
  const flag = setupFlag(argv);
  const spec = flag ?? env.FILEVORA_TELEMETRY_SETUP;
  if (spec === undefined || spec.trim() === '') {
    if (flag !== undefined)
      throw new Error(`${SETUP_FLAG} needs a module path`);
    return;
  }
  const url = resolveSetupModule(spec);
  const name = shownName(fileURLToPath(url));
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `Telemetry setup module did not finish loading within ${LOAD_TIMEOUT_MS / 1000} s: ${name}`,
          ),
        ),
      LOAD_TIMEOUT_MS,
    );
  });
  const load = import(url).catch((error: unknown) => {
    throw new Error(
      `Telemetry setup module failed to load (${name}): ${shownReason(error)}`,
    );
  });
  try {
    await Promise.race([load, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
