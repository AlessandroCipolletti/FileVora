import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { toolSpecs } from '../dist/mcp/catalog.js';
import { allowAll, selectTools } from '../dist/mcp/registry.js';
import {
  openConfined,
  resolveUploadRoot,
} from '../dist/mcp/tools/upload-local.js';
import type { Files } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
import {
  connectInProcess,
  FILEVORA_BIN,
  firstText,
  serverEnv,
  spawnMcpStdio,
  stackEnv,
} from './mcp-helpers.ts';
import { PNG } from './usage-helpers.ts';
import {
  errorCode,
  FORBIDDEN_TEXT,
  layout,
  patchMethod,
  PRINCIPAL,
  runtimeFor,
  T,
  TENANT,
  type ToolResult,
} from './mcp-upload-local-helpers.ts';

/** A PNG signature followed by `size - 8` filler bytes (sniffs as image/png). */
function pngOfSize(size: number): Buffer {
  const body = Buffer.alloc(size, 0x61);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(body);
  return body;
}

function withMaxUploadBytes(files: Files, max: number): Files['config'] {
  return { ...files.config, mcp: { ...files.config.mcp, maxUploadBytes: max } };
}

/** Patches one `node:fs/promises` export for the dist modules; returns the restore function. */
const fsp = createRequire(import.meta.url)('node:fs/promises') as Record<
  string,
  unknown
>;
function patchFsPromises(name: string, replacement: unknown): () => void {
  const original = fsp[name];
  fsp[name] = replacement;
  syncBuiltinESMExports();
  return () => {
    fsp[name] = original;
    syncBuiltinESMExports();
  };
}

test('races: symlink swaps between the checks and the open are detected', async () => {
  const { base, root, outside } = layout('filevora-mcp-race-');
  try {
    const inside = path.join(root, 'dir');
    mkdirSync(inside);
    writeFileSync(path.join(inside, 'a.png'), pngOfSize(100));
    writeFileSync(path.join(outside, 'a.png'), pngOfSize(200));
    const uploadRoot = await resolveUploadRoot(root);
    const swapIn = (): void => {
      renameSync(inside, `${inside}-held`);
      symlinkSync(outside, inside);
    };
    const swapOut = (): void => {
      rmSync(inside);
      renameSync(`${inside}-held`, inside);
    };
    const leafSwap = (): void => {
      renameSync(path.join(inside, 'a.png'), path.join(inside, 'a-held.png'));
      symlinkSync(path.join(outside, 'a.png'), path.join(inside, 'a.png'));
    };
    const leafRestore = (): void => {
      rmSync(path.join(inside, 'a.png'));
      renameSync(path.join(inside, 'a-held.png'), path.join(inside, 'a.png'));
    };
    const realOpen = fsp.open as (...args: unknown[]) => Promise<unknown>;
    const realRealpath = fsp.realpath as (
      ...args: unknown[]
    ) => Promise<string>;

    // Sanity: without a swap the file opens.
    const plain = await openConfined(uploadRoot, 'dir/a.png', 1_000);
    assert.equal(plain.bytes, 100);
    await plain.handle.close();

    const scenarios: Array<{
      name: string;
      patch: () => () => void;
      cleanup: () => void;
    }> = [
      {
        // The leaf becomes a symlink right before open: O_NOFOLLOW refuses it
        // (on Windows the lstat check would).
        name: 'leaf swapped before open',
        patch: () =>
          patchFsPromises('open', (...args: unknown[]) => {
            leafSwap();
            return realOpen(...args);
          }),
        cleanup: leafRestore,
      },
      {
        // A parent directory becomes a symlink to the outside right before
        // open: fstat differs from the checked file.
        name: 'parent swapped before open',
        patch: () =>
          patchFsPromises('open', (...args: unknown[]) => {
            swapIn();
            return realOpen(...args);
          }),
        cleanup: swapOut,
      },
      {
        // Swapped in before open and back right after: fstat still differs.
        name: 'parent swapped around open',
        patch: () =>
          patchFsPromises('open', async (...args: unknown[]) => {
            swapIn();
            try {
              return await realOpen(...args);
            } finally {
              swapOut();
            }
          }),
        cleanup: () => undefined,
      },
      {
        // Swapped in right after the first realpath (before lstat and open),
        // then left in place: the second realpath leaves the root.
        name: 'parent swapped after the first realpath',
        patch: () => {
          let calls = 0;
          return patchFsPromises('realpath', async (...args: unknown[]) => {
            const value = await realRealpath(...args);
            calls += 1;
            if (calls === 1) swapIn();
            return value;
          });
        },
        cleanup: swapOut,
      },
      {
        // Swapped in after the first realpath and back before the second:
        // the second stat sees the inside file, the handle the outside one.
        name: 'parent swapped in and back between the realpaths',
        patch: () => {
          let calls = 0;
          return patchFsPromises('realpath', async (...args: unknown[]) => {
            calls += 1;
            if (calls === 2) swapOut();
            const value = await realRealpath(...args);
            if (calls === 1) swapIn();
            return value;
          });
        },
        cleanup: () => undefined,
      },
      {
        // The leaf is replaced (rename over) by a hard link to an outside
        // file after the lstat and before the open: the opened file has two
        // links and is not the checked one.
        name: 'leaf replaced by a hard link to an outside file before open',
        patch: () =>
          patchFsPromises('open', (...args: unknown[]) => {
            linkSync(
              path.join(outside, 'a.png'),
              path.join(inside, 'a-hard.png'),
            );
            renameSync(
              path.join(inside, 'a.png'),
              path.join(inside, 'a-held.png'),
            );
            renameSync(
              path.join(inside, 'a-hard.png'),
              path.join(inside, 'a.png'),
            );
            return realOpen(...args);
          }),
        cleanup: leafRestore,
      },
      {
        // The leaf is replaced by another single-link regular file after the
        // lstat and before the open, and stays: the second realpath and stat
        // agree with the handle, so only fstat-vs-lstat sees the swap.
        name: 'leaf replaced by another regular file between lstat and open',
        patch: () =>
          patchFsPromises('open', (...args: unknown[]) => {
            writeFileSync(path.join(inside, 'a-new.png'), pngOfSize(300));
            renameSync(
              path.join(inside, 'a.png'),
              path.join(inside, 'a-held.png'),
            );
            renameSync(
              path.join(inside, 'a-new.png'),
              path.join(inside, 'a.png'),
            );
            return realOpen(...args);
          }),
        cleanup: leafRestore,
      },
    ];
    // The one open is read-only, never follows a leaf symlink, and never
    // blocks (isolates the O_NOFOLLOW layer, which the later checks back up).
    const flags: number[] = [];
    const restoreSpy = patchFsPromises('open', (...args: unknown[]) => {
      flags.push(args[1] as number);
      return realOpen(...args);
    });
    try {
      const spied = await openConfined(uploadRoot, 'dir/a.png', 1_000);
      await spied.handle.close();
    } finally {
      restoreSpy();
    }
    assert.equal(flags.length, 1);
    const { constants } = await import('node:fs');
    const used = flags[0]!;
    assert.equal(used & constants.O_NOFOLLOW, constants.O_NOFOLLOW);
    assert.equal(used & constants.O_NONBLOCK, constants.O_NONBLOCK);
    assert.equal(used & constants.O_NOCTTY, constants.O_NOCTTY);
    for (const write of [
      constants.O_WRONLY,
      constants.O_RDWR,
      constants.O_CREAT,
      constants.O_TRUNC,
      constants.O_APPEND,
    ])
      assert.equal(used & write, 0);
    for (const scenario of scenarios) {
      const restore = scenario.patch();
      try {
        await assert.rejects(
          openConfined(uploadRoot, 'dir/a.png', 1_000),
          (error: Error) => {
            assert.equal((error as { code?: string }).code, 'FORBIDDEN');
            assert.ok(!error.message.includes(base), scenario.name);
            return true;
          },
          scenario.name,
        );
      } finally {
        restore();
        scenario.cleanup();
      }
      // Back to normal after each scenario.
      const again = await openConfined(uploadRoot, 'dir/a.png', 1_000);
      assert.equal(again.bytes, 100, scenario.name);
      await again.handle.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test(
  'size: the cap is checked before any upload, bytes are never read past it, and a changing file is refused',
  T,
  async () => {
    const { base, root } = layout('filevora-mcp-size-');
    const stack = await startLocalStack(base);
    const { files } = stack;
    const uploadRoot = await resolveUploadRoot(root);
    const ctx = { principal: PRINCIPAL };
    try {
      writeFileSync(path.join(root, 'big.png'), pngOfSize(2048));
      writeFileSync(path.join(root, 'fits.png'), PNG);
      writeFileSync(path.join(root, 'grow.png'), pngOfSize(200 * 1024));
      writeFileSync(path.join(root, 'shrink.png'), pngOfSize(200 * 1024));
      const sessions: string[] = [];
      const aborted: string[] = [];
      let onPart: ((part: number) => void) | undefined;
      const restores = [
        patchMethod(files, 'createUpload', (original) => async (...args) => {
          const upload = await original(...args);
          sessions.push(upload.id);
          return upload;
        }),
        patchMethod(
          files,
          'writePart',
          (original) => async (id, part, body, request) => {
            const written = await original(id, part, body, request);
            onPart?.(part);
            return written;
          },
        ),
        patchMethod(files, 'abortUpload', (original) => async (id, request) => {
          aborted.push(id);
          return original(id, request);
        }),
      ];
      const mcp = await connectInProcess(
        runtimeFor(files, uploadRoot, {
          config: withMaxUploadBytes(files, 1024),
        }),
      );
      try {
        const result = (await mcp.client.callTool({
          name: 'upload_local_file',
          arguments: { path: 'big.png' },
        })) as ToolResult;
        assert.equal(errorCode(result), 'FILE_TOO_LARGE');
        assert.match(
          firstText(result),
          /1024 bytes \(FILEVORA_MCP_MAX_UPLOAD_BYTES\)/,
        );
        assert.equal(sessions.length, 0, 'no upload row');
        assert.equal((await files.list({}, ctx)).items.length, 0);
        const fits = (await mcp.client.callTool({
          name: 'upload_local_file',
          arguments: { path: 'fits.png' },
        })) as ToolResult;
        assert.notEqual(fits.isError, true, firstText(fits));
      } finally {
        await mcp.close();
      }

      // A file that grows or shrinks between the size check and the last read.
      const wide = await connectInProcess(runtimeFor(files, uploadRoot));
      try {
        for (const [name, change, code] of [
          [
            'grow.png',
            () => appendFileSync(path.join(root, 'grow.png'), pngOfSize(10)),
            'UPLOAD_SIZE_MISMATCH',
          ],
          [
            'shrink.png',
            () => truncateSync(path.join(root, 'shrink.png'), 1000),
            'UPLOAD_SIZE_MISMATCH',
          ],
        ] as const) {
          sessions.length = 0;
          aborted.length = 0;
          onPart = (part) => {
            if (part === 1) change();
          };
          const result = (await wide.client.callTool({
            name: 'upload_local_file',
            arguments: { path: name },
          })) as ToolResult;
          onPart = undefined;
          assert.equal(
            errorCode(result),
            code,
            `${name}: ${firstText(result)}`,
          );
          assert.equal(sessions.length, 1);
          assert.deepEqual(aborted, sessions, `${name}: aborted`);
          const upload = await files.getUpload(sessions[0]!, ctx);
          assert.equal(upload.status, 'aborted');
        }
        // Only fits.png is stored.
        assert.equal((await files.list({}, ctx)).items.length, 1);
      } finally {
        onPart = undefined;
        for (const restore of restores) restore();
        await wide.close();
      }
    } finally {
      await files.close();
      await stack.closeEmulator();
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test('gating: listed only for stdio + write + upload root, in every combination', () => {
  const allScopes = ['read', 'write', 'delivery'] as const;
  const subsets: Array<Array<(typeof allScopes)[number]>> = [];
  for (let mask = 0; mask < 1 << allScopes.length; mask += 1)
    subsets.push(allScopes.filter((_, i) => (mask & (1 << i)) !== 0));
  for (const transport of ['stdio', 'http', undefined] as const) {
    for (const scopes of subsets) {
      for (const uploadRoot of [true, false, undefined]) {
        for (const mode of ['data', 'diag', undefined] as const) {
          const listed = toolSpecs({
            scopes,
            ...(transport ? { transport } : {}),
            ...(uploadRoot !== undefined ? { uploadRoot } : {}),
            ...(mode ? { mode } : {}),
          }).some((item) => item.name === 'upload_local_file');
          const expected =
            transport !== 'http' &&
            scopes.includes('write') &&
            uploadRoot === true &&
            mode !== 'diag';
          assert.equal(
            listed,
            expected,
            JSON.stringify({ transport, scopes, uploadRoot, mode }),
          );
        }
      }
      // The runtime path: only stdio with a resolved root.
      for (const transport2 of ['stdio', 'http'] as const) {
        for (const root of [{ real: '/nowhere', dev: 0, ino: 0 }, undefined]) {
          const listed = selectTools({
            transport: transport2,
            config: null,
            options: {},
            env: {},
            identity: null,
            scopes: [...scopes],
            authorize: allowAll,
            stderr: () => undefined,
            ...(root ? { uploadRoot: root } : {}),
          }).some((item) => item.name === 'upload_local_file');
          assert.equal(
            listed,
            transport2 === 'stdio' &&
              root !== undefined &&
              scopes.includes('write'),
          );
        }
      }
    }
  }
});

test('file descriptors: openConfined never leaks a handle on any refusal', async () => {
  const { base, root } = layout('filevora-mcp-fd-');
  const fdDir = process.platform === 'win32' ? null : '/dev/fd';
  try {
    writeFileSync(path.join(root, 'big.png'), pngOfSize(4096));
    writeFileSync(path.join(root, 'ok.png'), PNG);
    writeFileSync(path.join(root, '.env'), PNG);
    mkdirSync(path.join(root, 'dir'));
    const uploadRoot = await resolveUploadRoot(root);
    const count = (): number =>
      fdDir ? (readdirSync(fdDir) as string[]).length : 0;
    // Warm up lazily opened descriptors (none expected, but be fair).
    const warm = await openConfined(uploadRoot, 'ok.png', 1_000_000);
    await warm.handle.close();
    const before = count();
    const realRealpath = fsp.realpath as (
      ...args: unknown[]
    ) => Promise<string>;
    for (let i = 0; i < 25; i += 1) {
      // After the open: over the cap.
      await assert.rejects(openConfined(uploadRoot, 'big.png', 1_000), {
        code: 'FILE_TOO_LARGE',
      });
      // After the open: the second realpath disagrees.
      let calls = 0;
      const restore = patchFsPromises(
        'realpath',
        async (...args: unknown[]) => {
          calls += 1;
          return calls === 2 ? `${root}-elsewhere` : realRealpath(...args);
        },
      );
      try {
        await assert.rejects(openConfined(uploadRoot, 'ok.png', 1_000_000), {
          code: 'FORBIDDEN',
        });
      } finally {
        restore();
      }
      // Before the open: lexical, name, directory, and missing refusals.
      for (const [relative, code] of [
        ['../x', 'FORBIDDEN'],
        ['.env', 'FORBIDDEN'],
        ['dir', 'FORBIDDEN'],
        ['missing.png', 'FILE_NOT_FOUND'],
      ] as const) {
        await assert.rejects(openConfined(uploadRoot, relative, 1_000_000), {
          code,
        });
      }
    }
    if (fdDir) assert.equal(count(), before, 'open descriptors after refusals');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test(
  'upload errors: empty files, unreadable files, and reserved attrs never leak a handle, a session, or a path',
  T,
  async () => {
    const { base, root } = layout('filevora-mcp-errors-');
    const stack = await startLocalStack(base);
    const { files } = stack;
    const uploadRoot = await resolveUploadRoot(root);
    const ctx = { principal: PRINCIPAL };
    // Every handle the tool opens, to prove each one is closed (fd -1).
    const handles: Array<{ fd: number }> = [];
    const realOpen = fsp.open as (...args: unknown[]) => Promise<{
      fd: number;
      read: (...args: unknown[]) => Promise<unknown>;
    }>;
    let failReadAfter: number | undefined;
    const restoreOpen = patchFsPromises('open', async (...args: unknown[]) => {
      const handle = await realOpen(...args);
      handles.push(handle);
      if (failReadAfter !== undefined) {
        const realRead = handle.read.bind(handle);
        let reads = 0;
        handle.read = async (...readArgs: unknown[]) => {
          reads += 1;
          if (reads > failReadAfter!)
            throw new Error(`EIO: i/o error, read '${root}/unreadable.png'`);
          return realRead(...readArgs);
        };
      }
      return handle;
    });
    const sessions: string[] = [];
    const aborted: string[] = [];
    const restores = [
      patchMethod(files, 'createUpload', (original) => async (...args) => {
        const upload = await original(...args);
        sessions.push(upload.id);
        return upload;
      }),
      patchMethod(files, 'abortUpload', (original) => async (id, request) => {
        aborted.push(id);
        return original(id, request);
      }),
    ];
    const mcp = await connectInProcess(runtimeFor(files, uploadRoot));
    const call = async (args: Record<string, unknown>): Promise<ToolResult> =>
      (await mcp.client.callTool({
        name: 'upload_local_file',
        arguments: args,
      })) as ToolResult;
    try {
      writeFileSync(path.join(root, 'empty.png'), '');
      writeFileSync(path.join(root, 'unreadable.png'), pngOfSize(4096));
      writeFileSync(path.join(root, 'ok.png'), PNG);

      // Empty: a clear answer, no session.
      const empty = await call({ path: 'empty.png' });
      assert.equal(errorCode(empty), 'INVALID_CONFIG');
      assert.match(firstText(empty), /empty/);
      assert.equal(sessions.length, 0);

      // A read error on the sniff read: fixed message, no path, no session.
      failReadAfter = 0;
      const head = await call({ path: 'unreadable.png' });
      assert.equal(errorCode(head), 'UPLOAD_SIZE_MISMATCH');
      assert.equal(
        firstText(head),
        'UPLOAD_SIZE_MISMATCH: The file could not be read; nothing was stored.',
      );
      assert.equal(sessions.length, 0);
      // A read error after the session opened: aborted, same message.
      failReadAfter = 1;
      const part = await call({ path: 'unreadable.png' });
      failReadAfter = undefined;
      assert.equal(errorCode(part), 'UPLOAD_SIZE_MISMATCH');
      assert.ok(!JSON.stringify(part).includes(root));
      assert.equal(sessions.length, 1);
      assert.deepEqual(aborted, sessions);
      assert.equal(
        (await files.getUpload(sessions[0]!, ctx)).status,
        'aborted',
      );

      // attrs are the same bag as create_text_file / import_from_url attrs:
      // reserved keys are refused before any session; others round-trip.
      sessions.length = 0;
      const reserved = await call({
        path: 'ok.png',
        attrs: { filevoraWebhookUrl: 'https://example.com/hook' },
      });
      assert.equal(errorCode(reserved), 'INVALID_CONFIG');
      assert.equal(sessions.length, 0);
      const stored = await call({ path: 'ok.png', attrs: { team: 'blue' } });
      assert.notEqual(stored.isError, true, firstText(stored));
      const fileId = (stored.structuredContent as { file: { id: string } }).file
        .id;
      const record = await files.get(fileId, ctx);
      assert.deepEqual(record.attrs, { team: 'blue' });

      // Every handle the tool opened is closed.
      assert.ok(handles.length >= 5, String(handles.length));
      for (const handle of handles) assert.equal(handle.fd, -1);
      assert.equal((await files.list({}, ctx)).items.length, 1);
    } finally {
      for (const restore of restores) restore();
      restoreOpen();
      await mcp.close();
      await files.close();
      await stack.closeEmulator();
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test(
  'cancellation mid-upload aborts the upload and leaves no file',
  T,
  async () => {
    const { base, root } = layout('filevora-mcp-cancel-');
    const stack = await startLocalStack(base);
    const { files } = stack;
    const uploadRoot = await resolveUploadRoot(root);
    const ctx = { principal: PRINCIPAL };
    try {
      const size = 3 * 1024 * 1024;
      writeFileSync(path.join(root, 'large.png'), pngOfSize(size));
      const sessions: string[] = [];
      let partsWritten = 0;
      let abortedResolve!: (id: string) => void;
      const abortedId = new Promise<string>((resolve) => {
        abortedResolve = resolve;
      });
      const restores = [
        patchMethod(files, 'createUpload', (original) => async (...args) => {
          const upload = await original(...args);
          sessions.push(upload.id);
          return upload;
        }),
        patchMethod(files, 'writePart', (original) => async (...args) => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          partsWritten += 1;
          return original(...args);
        }),
        patchMethod(files, 'abortUpload', (original) => async (id, request) => {
          await original(id, request);
          abortedResolve(id);
        }),
      ];
      const mcp = await connectInProcess(runtimeFor(files, uploadRoot));
      try {
        const controller = new AbortController();
        const updates: number[] = [];
        await assert.rejects(
          mcp.client.callTool(
            { name: 'upload_local_file', arguments: { path: 'large.png' } },
            {
              signal: controller.signal,
              onprogress: (update) => {
                updates.push(update.progress);
                if (updates.length === 3) controller.abort();
              },
            },
          ),
        );
        const id = await Promise.race([
          abortedId,
          new Promise<string>((_, reject) =>
            setTimeout(
              () => reject(new Error('abortUpload not called')),
              10_000,
            ),
          ),
        ]);
        assert.equal(id, sessions[0]);
        const upload = await files.getUpload(id, ctx);
        assert.equal(upload.status, 'aborted');
        assert.ok(upload.partCount > 10);
        assert.ok(partsWritten < upload.partCount, 'stopped before the end');
        assert.deepEqual(
          updates,
          [...updates].sort((a, b) => a - b),
        );
        assert.equal((await files.list({}, ctx)).items.length, 0);
        await assert.rejects(files.get(upload.fileId, ctx), {
          code: 'FILE_NOT_FOUND',
        });
      } finally {
        for (const restore of restores) restore();
        await mcp.close();
      }
    } finally {
      await files.close();
      await stack.closeEmulator();
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test(
  'filevora mcp: --upload-root fails fast, --list-tools reflects it, and stdio uploads work',
  T,
  async () => {
    const { base, root, outside } = layout('filevora-mcp-cli-');
    const stack = await startLocalStack(base);
    try {
      writeFileSync(path.join(base, 'not-a-dir.png'), PNG);
      const env = serverEnv();
      // 6. A root that is not a directory (or the file system root): exit 1.
      for (const bad of ['./nope', './not-a-dir.png', '/']) {
        const run = spawnSync(
          process.execPath,
          [
            FILEVORA_BIN,
            'mcp',
            '--tenant',
            't',
            '--scopes',
            'write',
            '--upload-root',
            bad,
          ],
          { cwd: base, env, encoding: 'utf8', timeout: 30_000, input: '' },
        );
        assert.equal(run.status, 1, `${bad}: ${run.stderr}`);
        assert.match(run.stderr, /upload root/);
        assert.match(run.stderr, /INVALID_CONFIG/);
        assert.ok(!run.stderr.includes(base), 'path echoed');
        assert.equal(run.stdout, '', 'nothing on stdout');
      }
      // The env variable is checked the same way.
      const envRun = spawnSync(
        process.execPath,
        [FILEVORA_BIN, 'mcp', '--tenant', 't', '--list-tools'],
        {
          cwd: base,
          env: { ...env, FILEVORA_MCP_UPLOAD_ROOT: './nope' },
          encoding: 'utf8',
          timeout: 30_000,
        },
      );
      assert.equal(envRun.status, 1, envRun.stderr);

      // --list-tools lists it only with a root and scope write.
      const list = (extra: string[]): string[] => {
        const run = spawnSync(
          process.execPath,
          [
            FILEVORA_BIN,
            'mcp',
            '--tenant',
            't',
            '--list-tools',
            '--json',
            ...extra,
          ],
          { cwd: base, env, encoding: 'utf8', timeout: 30_000 },
        );
        assert.equal(run.status, 0, run.stderr);
        assert.ok(!run.stdout.includes(root), 'root in --list-tools');
        return (
          JSON.parse(run.stdout) as { tools: Array<{ name: string }> }
        ).tools.map((tool) => tool.name);
      };
      assert.ok(
        !list(['--scopes', 'read,write']).includes('upload_local_file'),
      );
      assert.ok(
        !list(['--scopes', 'read', '--upload-root', './root']).includes(
          'upload_local_file',
        ),
      );
      assert.ok(
        list(['--scopes', 'read,write', '--upload-root', './root']).includes(
          'upload_local_file',
        ),
      );

      // A real stdio server with the root: upload, refuse an escape, never
      // echo the root on stderr.
      writeFileSync(path.join(root, 'cli.png'), PNG);
      writeFileSync(path.join(outside, 'secret.png'), PNG);
      const mcp = await spawnMcpStdio({
        args: [
          '--tenant',
          TENANT,
          '--scopes',
          'read,write',
          '--upload-root',
          root,
        ],
        env: stackEnv(base, stack.emulatorUrl),
      });
      try {
        const { tools } = await mcp.client.listTools();
        assert.ok(tools.some((tool) => tool.name === 'upload_local_file'));
        const ok = (await mcp.client.callTool({
          name: 'upload_local_file',
          arguments: { path: 'cli.png' },
        })) as ToolResult;
        assert.notEqual(ok.isError, true, firstText(ok) + mcp.stderr());
        assert.equal(
          (ok.structuredContent as { bytes: number }).bytes,
          PNG.byteLength,
        );
        const escape = (await mcp.client.callTool({
          name: 'upload_local_file',
          arguments: { path: '../outside/secret.png' },
        })) as ToolResult;
        assert.equal(firstText(escape), FORBIDDEN_TEXT);
        assert.ok(!mcp.stderr().includes(root), 'root on stderr');
        assert.ok(!mcp.stderr().includes('secret.png'), 'path on stderr');
      } finally {
        await mcp.close();
      }
    } finally {
      await stack.files.close();
      await stack.closeEmulator();
      rmSync(base, { recursive: true, force: true });
    }
  },
);
