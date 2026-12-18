import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { allowAll } from '../dist/mcp/registry.js';
import type { McpRuntime, McpUploadRoot } from '../dist/mcp/types.js';
import type { Files } from '../dist/server/index.js';

/**
 * 1.6.0 step 04c: `upload_local_file` (experimental, stdio only, D18). Off by
 * default; registered only with an operator upload root and scope `write`;
 * never over HTTP. Every confinement attack a model can try through `path`
 * (absolute paths, `..`, backslashes, NUL and control characters, Unicode
 * look-alikes, hidden and key files, symlinks and symlinked directories that
 * leave the root, hard links, FIFOs, sockets, devices, a file that grows or
 * shrinks while read, and symlink swaps between the checks and the open) is
 * refused without echoing the path or the root. Needs `REDIS_URL`.
 */

const T = { timeout: 150_000 };
const TENANT = 'tenant-upload-local-4c';
const PRINCIPAL = { id: 'mcp-uploader', tenantId: TENANT };
const FORBIDDEN_TEXT =
  'FORBIDDEN: Path is outside the upload root or not a regular file that may be uploaded.';

type ToolResult = {
  content: unknown;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function errorCode(result: ToolResult): string | undefined {
  return (result.structuredContent as { error?: { code: string } } | undefined)
    ?.error?.code;
}

function runtimeFor(
  files: Files,
  root: McpUploadRoot | undefined,
  overrides: Partial<McpRuntime> = {},
): McpRuntime {
  return {
    transport: 'stdio',
    config: files.config,
    options: {},
    env: {},
    identity: { principal: PRINCIPAL, source: 'stdio-config' },
    scopes: ['read', 'write'],
    authorize: allowAll,
    stderr: () => undefined,
    files,
    ...(root ? { uploadRoot: root } : {}),
    ...overrides,
  };
}

/**
 * Replaces one method on the `files` instance (an own property shadowing the
 * prototype method); returns the restore function. The instance is shared,
 * so no second database or storage client is ever created.
 */
function patchMethod<K extends keyof Files>(
  files: Files,
  name: K,
  make: (original: Files[K]) => Files[K],
): () => void {
  const original = (files[name] as (...args: unknown[]) => unknown).bind(
    files,
  ) as Files[K];
  Object.defineProperty(files, name, {
    value: make(original),
    configurable: true,
    writable: true,
  });
  return () => {
    delete (files as unknown as Record<string, unknown>)[name as string];
  };
}

/** A temp layout: `<base>/root` (the upload root) and `<base>/outside`. */
function layout(prefix: string): {
  base: string;
  root: string;
  outside: string;
} {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  return { base, root, outside };
}

export {
  FORBIDDEN_TEXT,
  PRINCIPAL,
  T,
  TENANT,
  errorCode,
  layout,
  patchMethod,
  runtimeFor,
};
export type { ToolResult };
