import { type BigIntStats, constants } from 'node:fs';
import {
  type FileHandle,
  lstat,
  open,
  readlink,
  realpath,
  stat,
} from 'node:fs/promises';
import path from 'node:path';
import { fail } from '../../errors/error.js';
import { sniffMime } from '../../mime.js';
import {
  isDeduplicatedCreateUpload,
  type Visibility,
} from '../../types/index.js';
import { projectFileSummary, writeSummaryText } from '../project.js';
import type {
  McpDataContext,
  McpDataToolHandler,
  McpUploadRoot,
} from '../types.js';
import { displayName, stringArg, throwIfCancelled } from './shared.js';

/**
 * `upload_local_file` (ADR 0038, D18; experimental, stdio only). Reads one
 * regular file from the operator's upload root and stores it through the
 * chunked upload path (`createUpload` → `writePart` → `completeUpload`, as
 * `uploadFormFile` in `frameworks/next.ts`).
 *
 * Threat model: the adversary is the model, which controls `path` but has no
 * tool to create files or symbolic links. Confinement:
 *
 * 1. Lexical: no control characters (NUL included), no backslash, not
 *    absolute (POSIX or Windows, drive letters too), no `..` segment, not the
 *    root itself, no hidden segment (a dot first, after folding), no
 *    private-key, key-store, or credential file name (`KEY_FILE` and the
 *    rules next to it; case-, width-, and ignorable-insensitive).
 * 2. The root is still the directory the server started with (dev/ino).
 * 3. `realpath` of the candidate must be strictly inside `realpath(root)`,
 *    and its segments pass the same name rules (a symlink inside the root
 *    cannot point at `.env`).
 * 4. `lstat` of the resolved path: a regular file with exactly one link (a
 *    hard link could reach a file outside the root).
 * 5. `open(O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY)`: a symlink swapped
 *    in for the leaf fails, a FIFO swapped in never blocks.
 * 6. `fstat` of the open handle equals the `lstat` of step 4 (dev/ino), a
 *    second `realpath` of the candidate is the same path, and its `stat` is
 *    the same file; on Linux `/proc/self/fd/<fd>` must name the same path.
 *
 * Residual race (documented, out of the threat model): a local attacker who
 * can write inside the root and swaps a directory component several times
 * between those checks. Windows has no `O_NOFOLLOW`; there the leaf check is
 * the `lstat` of step 4 only.
 *
 * Every confinement failure is `FORBIDDEN` with one fixed message, so the
 * model cannot probe the file system; `FILE_NOT_FOUND` is answered only when
 * the missing component lies inside the root on a path without symlinks. The
 * requested path and the root are never echoed in results, errors, logs, or
 * telemetry. Bytes are streamed part by part and never read past the size
 * checked against `mcp.maxUploadBytes`.
 */

const FORBIDDEN_MESSAGE =
  'Path is outside the upload root or not a regular file that may be uploaded.';

/** `mcp.maxUploadBytes` when the server config is not known (schema default). */
const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

/** Bytes read before the upload starts to detect the media type. */
const SNIFF_BYTES = 64;

function forbidden(): Error {
  return fail('FORBIDDEN', { message: FORBIDDEN_MESSAGE });
}

function notFound(): Error {
  return fail('FILE_NOT_FOUND', {
    message: 'No file exists at that path inside the upload root.',
  });
}

function changed(): Error {
  return fail('UPLOAD_SIZE_MISMATCH', {
    message: 'The file changed while it was read; nothing was stored.',
  });
}

/**
 * Refused file names, matched on the folded name (see `allowedSegment`). The
 * rule is "a format whose content is a secret by construction": private keys
 * and key stores, password databases, and credential files. Everything else
 * is the operator's choice of what to put in the root.
 *
 * - OpenSSH private keys, also with a suffix (`id_rsa`, `id_ed25519_sk`,
 *   `id_rsa_work`, `id_ecdsa.old`); the public half (`*.pub`) stays allowed.
 * - Key and key-store formats: `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.p8`
 *   (Apple/PKCS#8), `*.ppk` (PuTTY), `*.jks`, `*.keystore` (Java), `*.kdbx`
 *   and `*.kdb` (KeePass).
 * - Credential files: `credentials` and `credentials.*` (the AWS CLI and the
 *   AWS console CSV download), `*_accesskeys.csv` (AWS console).
 */
const KEY_FILE = /^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?(?:[._-].*)?$/;
const PUBLIC_KEY = /\.pub$/;
const KEY_EXTENSION = /\.(?:pem|key|p12|pfx|p8|ppk|jks|keystore|kdbx|kdb)$/;
const CREDENTIAL_FILE = /^credentials(?:\..*)?$|_accesskeys\.csv$/;
const CONTROL = /\p{Cc}/u;
/**
 * Code points a file system may ignore when it compares names (HFS+ ignores
 * ZWJ/ZWNJ, bidi marks, and similar, so `‌.env` can open `.env`). They
 * are removed before the rules run, so they cannot hide a refused name.
 */
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;

/**
 * Whether one path segment may be read. Default-ignorable code points are
 * removed, then the name is folded with NFKC and lower-cased so full-width
 * characters, look-alike dots, and case-insensitive or normalization-
 * insensitive file systems (APFS, HFS+, NTFS) cannot dodge the rules;
 * trailing dots and spaces are ignored like Windows does.
 */
function allowedSegment(segment: string): boolean {
  if (segment === '' || segment === '.' || segment === '..') return false;
  if (CONTROL.test(segment)) return false;
  const folded = segment
    .replace(IGNORABLE, '')
    .normalize('NFKC')
    .toLowerCase()
    .normalize('NFKC');
  // Hidden files and directories: .env*, .git/, .ssh/, .aws/, .npmrc, ...
  if (folded.startsWith('.')) return false;
  const bare = folded.replace(/[. ]+$/u, '');
  if (bare === '') return false;
  if (KEY_FILE.test(bare) && !PUBLIC_KEY.test(bare)) return false;
  if (KEY_EXTENSION.test(bare) || CREDENTIAL_FILE.test(bare)) return false;
  if (process.platform === 'win32') {
    // Alternate data streams (`a.png:secret`) and 8.3 short names
    // (`ENV~1` can name `.env`).
    if (segment.includes(':') || /~\d/u.test(segment)) return false;
  }
  return true;
}

/** The validated segments of a model-supplied relative path. */
function segmentsOf(relative: string): string[] {
  if (CONTROL.test(relative) || relative.includes('\\')) throw forbidden();
  if (
    path.posix.isAbsolute(relative) ||
    path.win32.isAbsolute(relative) ||
    /^[A-Za-z]:/.test(relative)
  )
    throw forbidden();
  const raw = relative.split('/');
  // `..` anywhere is refused, even when it would stay inside the root.
  if (raw.some((segment) => segment.normalize('NFKC') === '..'))
    throw forbidden();
  const segments = raw.filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0) throw forbidden();
  if (!segments.every(allowedSegment)) throw forbidden();
  return segments;
}

/**
 * Resolves the operator's upload root (relative to `cwd`) to its realpath.
 * Throws `INVALID_CONFIG` (the path is never echoed) unless it names an
 * existing directory that is not the file system root.
 */
export async function resolveUploadRoot(
  dir: string,
  cwd: string = process.cwd(),
): Promise<McpUploadRoot> {
  const invalid = (): Error =>
    fail('INVALID_CONFIG', {
      message:
        'The MCP upload root (--upload-root or FILEVORA_MCP_UPLOAD_ROOT) must name an existing directory other than the file system root.',
    });
  if (dir.length === 0 || CONTROL.test(dir)) throw invalid();
  let real: string;
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    real = await realpath(path.resolve(cwd, dir));
    info = await stat(real);
  } catch {
    throw invalid();
  }
  if (!info.isDirectory() || path.parse(real).root === real) throw invalid();
  return { real, dev: info.dev, ino: info.ino };
}

/** The root is still the directory the server started with. */
async function assertRoot(root: McpUploadRoot): Promise<void> {
  const info = await lstat(root.real).catch(() => null);
  if (
    !info ||
    !info.isDirectory() ||
    info.dev !== root.dev ||
    info.ino !== root.ino
  )
    throw forbidden();
}

/** `real` lies strictly inside the root and every segment below it is allowed. */
function assertInside(root: McpUploadRoot, real: string): void {
  if (real === root.real || !real.startsWith(root.real + path.sep))
    throw forbidden();
  const below = path.relative(root.real, real).split(path.sep);
  if (!below.every(allowedSegment)) throw forbidden();
}

function singleRegularFile(info: BigIntStats): boolean {
  return info.isFile() && info.nlink === 1n;
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * After `realpath` failed: `FILE_NOT_FOUND` only when the walk from the root
 * meets a missing component before any symlink (the answer then says nothing
 * about the world outside the root); `FORBIDDEN` otherwise.
 */
async function missingOrForbidden(
  root: McpUploadRoot,
  segments: readonly string[],
): Promise<Error> {
  let current = root.real;
  for (const segment of segments) {
    current = path.join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? notFound() : forbidden();
    }
    if (info.isSymbolicLink()) return forbidden();
    if (!info.isDirectory()) return notFound();
  }
  return forbidden();
}

/** Flags of the one `open`: read-only, never follow a leaf symlink, never block. */
const OPEN_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0) |
  (constants.O_NOCTTY ?? 0);

/**
 * Opens `relative` inside `root` (see the module comment for the checks).
 * The caller closes `handle`. `bytes` is the size checked against
 * `maxBytes` (`FILE_TOO_LARGE` above it); nothing past it is ever read.
 */
export async function openConfined(
  root: McpUploadRoot,
  relative: string,
  maxBytes: number,
): Promise<{ handle: FileHandle; bytes: number; realPath: string }> {
  const segments = segmentsOf(relative);
  await assertRoot(root);
  const candidate = path.join(root.real, ...segments);
  let real: string;
  try {
    real = await realpath(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR')
      throw await missingOrForbidden(root, segments);
    throw forbidden();
  }
  assertInside(root, real);
  const before = await lstat(real, { bigint: true }).catch(() => null);
  if (!before || !singleRegularFile(before)) throw forbidden();
  let handle: FileHandle;
  try {
    handle = await open(real, OPEN_FLAGS);
  } catch {
    throw forbidden();
  }
  try {
    const opened = await handle.stat({ bigint: true }).catch(() => null);
    if (!opened || !singleRegularFile(opened) || !sameFile(opened, before))
      throw forbidden();
    // A component swapped between the first realpath and the open shows up
    // as a different path or a different file now.
    const again = await realpath(candidate).catch(() => null);
    if (again !== real) throw forbidden();
    const after = await stat(again, { bigint: true }).catch(() => null);
    if (!after || !sameFile(after, opened)) throw forbidden();
    if (process.platform === 'linux') {
      const linked = await readlink(`/proc/self/fd/${handle.fd}`).catch(
        () => null,
      );
      if (linked !== null && linked !== real) throw forbidden();
    }
    const bytes = Number(opened.size);
    if (bytes > maxBytes) {
      throw fail('FILE_TOO_LARGE', {
        message: `The file is larger than the MCP upload limit of ${maxBytes} bytes (FILEVORA_MCP_MAX_UPLOAD_BYTES).`,
      });
    }
    return { handle, bytes, realPath: real };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/** `mcp.maxUploadBytes` of the server, never above `defaults.maxFileBytes`. */
function maxUploadBytes(ctx: McpDataContext): number {
  const config = ctx.runtime.config ?? ctx.files.config;
  const configured =
    (config as { mcp?: { maxUploadBytes?: number } } | undefined)?.mcp
      ?.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  const fileMax = config?.defaults?.maxFileBytes;
  return typeof fileMax === 'number'
    ? Math.min(configured, fileMax)
    : configured;
}

/**
 * Reads exactly `length` bytes at `position`; a short read means the file
 * shrank after the size check.
 */
async function readExactly(
  handle: FileHandle,
  length: number,
  position: number,
): Promise<Uint8Array> {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await readAt(
      handle,
      buffer,
      filled,
      length - filled,
      position + filled,
    );
    if (bytesRead === 0) throw changed();
    filled += bytesRead;
  }
  return buffer;
}

/**
 * One positioned read. An I/O error becomes `UPLOAD_SIZE_MISMATCH` with a
 * fixed message: a raw `node:fs` error never reaches the model.
 */
async function readAt(
  handle: FileHandle,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
): Promise<{ bytesRead: number }> {
  try {
    return await handle.read(buffer, offset, length, position);
  } catch {
    throw fail('UPLOAD_SIZE_MISMATCH', {
      message: 'The file could not be read; nothing was stored.',
    });
  }
}

/** Media type to declare: the sniffed one; the service checks the bytes again. */
function declaredMime(head: Uint8Array, name: string): string {
  const sniffed = sniffMime(head);
  if (sniffed) return sniffed;
  // CSV has no signature; the service accepts it when the bytes look like text.
  if (name.toLowerCase().endsWith('.csv')) return 'text/csv';
  return 'application/octet-stream';
}

function visibilityArg(args: Record<string, unknown>): Visibility | undefined {
  const value = stringArg(args, 'visibility');
  return value === 'public' || value === 'private' ? value : undefined;
}

function attrsArg(
  args: Record<string, unknown>,
): Record<string, string> | undefined {
  if (!Object.hasOwn(args, 'attrs')) return undefined;
  const value = args.attrs;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const attrs: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') attrs[key] = item;
  }
  return attrs;
}

async function uploadLocalFile(
  args: Record<string, unknown>,
  ctx: McpDataContext,
) {
  const root = ctx.runtime.uploadRoot;
  // Registered only on stdio with a root; refuse anyway if called otherwise.
  if (!root || ctx.runtime.transport !== 'stdio') throw forbidden();
  const relative = stringArg(args, 'path')!;
  const requestedName = stringArg(args, 'name');
  const chosenName =
    requestedName !== undefined ? displayName(requestedName) : undefined;
  const { handle, bytes } = await openConfined(
    root,
    relative,
    maxUploadBytes(ctx),
  );
  try {
    // Default name: the last segment the model asked for (already checked).
    const name = chosenName ?? displayName(segmentsOf(relative).at(-1)!);
    // The service would answer FILE_TOO_LARGE for 0 bytes; say what it is.
    if (bytes === 0)
      throw fail('INVALID_CONFIG', {
        message: 'The file is empty; nothing was stored.',
      });
    const head = await readExactly(handle, Math.min(bytes, SNIFF_BYTES), 0);
    const visibility = visibilityArg(args);
    const preset = stringArg(args, 'preset');
    const attrs = attrsArg(args);
    throwIfCancelled(ctx.signal);
    // The service enforces maxFileBytes, the policy, the allowed types, the
    // quota, and visibility rules, exactly as for POST /uploads.
    const created = await ctx.files.createUpload(
      {
        filename: name,
        mimeType: declaredMime(head, name),
        bytes,
        ...(visibility ? { visibility } : {}),
        ...(preset ? { preset } : {}),
        // `attrs` are stored in the host attribute bag (`metadata`), as the
        // `attrs` of POST /files/text and POST /files/from-url.
        ...(attrs ? { metadata: attrs } : {}),
      },
      ctx.request,
    );
    if (isDeduplicatedCreateUpload(created)) {
      return {
        content: [
          {
            type: 'text' as const,
            text: writeSummaryText('upload_local_file'),
          },
        ],
        structuredContent: { file: projectFileSummary(created.file), bytes },
      };
    }
    const session = created;
    try {
      let written = 0;
      for (let part = 1; part <= session.partCount; part += 1) {
        throwIfCancelled(ctx.signal);
        const length = Math.min(session.partSize, bytes - written);
        if (length <= 0) break;
        const chunk = await readExactly(handle, length, written);
        await ctx.files.writePart(session.id, part, chunk, ctx.request);
        written += length;
        await ctx.progress?.({
          progress: written,
          total: bytes,
          message: 'uploading',
        });
      }
      // Bytes beyond the checked size mean the file grew: refuse.
      const extra = await readAt(handle, Buffer.alloc(1), 0, 1, bytes);
      if (written !== bytes || extra.bytesRead > 0) throw changed();
      throwIfCancelled(ctx.signal);
      const record = await ctx.files.completeUpload(
        session.id,
        {},
        ctx.request,
      );
      return {
        content: [
          {
            type: 'text' as const,
            text: writeSummaryText('upload_local_file'),
          },
        ],
        structuredContent: { file: projectFileSummary(record), bytes },
      };
    } catch (error) {
      // Cancelled, the file changed, or the service refused the bytes: no
      // partial upload is left behind (a verified one cannot be aborted).
      await ctx.files
        .abortUpload(session.id, ctx.request)
        .catch(() => undefined);
      throw error;
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export const uploadLocalHandlers: Record<string, McpDataToolHandler> = {
  upload_local_file: uploadLocalFile,
};
