import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  MCP_TOOL_SPECS,
  type McpToolSpec,
  toolSpecs,
} from '../dist/mcp/catalog.js';
import { writeSummaryText } from '../dist/mcp/project.js';
import { allowAll, selectTools } from '../dist/mcp/registry.js';
import {
  openConfined,
  resolveUploadRoot,
} from '../dist/mcp/tools/upload-local.js';
import type {
  McpAuthorizeInput,
  McpRuntime,
  McpUploadRoot,
} from '../dist/mcp/types.js';
import type { Files } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
import {
  connectInProcess,
  FILEVORA_BIN,
  firstText,
  schemaIssues,
  serverEnv,
  spawnMcpStdio,
  stackEnv,
} from './mcp-helpers.ts';
import { PNG } from './usage-helpers.ts';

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

const spec: McpToolSpec = MCP_TOOL_SPECS.find(
  (item) => item.name === 'upload_local_file',
)!;

function errorCode(result: ToolResult): string | undefined {
  return (result.structuredContent as { error?: { code: string } } | undefined)
    ?.error?.code;
}

/** A PNG signature followed by `size - 8` filler bytes (sniffs as image/png). */
function pngOfSize(size: number): Buffer {
  const body = Buffer.alloc(size, 0x61);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(body);
  return body;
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

function withMaxUploadBytes(files: Files, max: number): Files['config'] {
  return { ...files.config, mcp: { ...files.config.mcp, maxUploadBytes: max } };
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

test('catalog: upload_local_file is stdio-only, root-gated, write-scoped, experimental, and honest', () => {
  assert.equal(spec.mode, 'data');
  assert.equal(spec.scope, 'write');
  assert.equal(spec.operation, 'upload.create');
  assert.deepEqual(spec.transports, ['stdio']);
  assert.equal(spec.long, true);
  assert.equal(spec.experimental, true);
  assert.ok(spec.description.startsWith('[Experimental]'));
  assert.equal(spec.requiresUploadRoot, true);
  assert.deepEqual(spec.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  });
  assert.equal(spec.inputSchema.additionalProperties, false);
  assert.deepEqual(spec.inputSchema.required, ['path']);
  const declared = JSON.stringify(spec.inputSchema);
  for (const forbidden of ['"tenantId"', '"ownerId"', '"env"', '"metadata"']) {
    assert.ok(!declared.includes(forbidden), forbidden);
  }
  const pathSchema = (spec.inputSchema.properties as Record<string, unknown>)
    .path as { maxLength: number; description: string };
  assert.equal(pathSchema.maxLength, 1024);
  assert.match(pathSchema.description, /symlink race/);

  // Off by default: no transport, scope set, or filter lists it without a root.
  const scopes = ['read', 'write', 'delivery'] as const;
  for (const transport of ['stdio', 'http', undefined] as const) {
    const names = toolSpecs({
      scopes,
      ...(transport ? { transport } : {}),
    }).map((item) => item.name);
    assert.ok(!names.includes('upload_local_file'), String(transport));
  }
  // Never over HTTP, even with a root (step 05 repeats this on the handler).
  assert.ok(
    !toolSpecs({ scopes, transport: 'http', uploadRoot: true }).some(
      (item) => item.name === 'upload_local_file',
    ),
  );
  // stdio + root + write: listed; without write: not listed.
  assert.ok(
    toolSpecs({ scopes, transport: 'stdio', uploadRoot: true }).includes(spec),
  );
  assert.ok(
    !toolSpecs({
      scopes: ['read', 'delivery'],
      transport: 'stdio',
      uploadRoot: true,
    }).includes(spec),
  );
  const fakeRoot = { real: '/nowhere', dev: 0, ino: 0 };
  const base = {
    config: null,
    options: {},
    env: {},
    identity: null,
    authorize: allowAll,
    stderr: () => undefined,
  };
  assert.ok(
    !selectTools({
      ...base,
      transport: 'http',
      scopes: [...scopes],
      uploadRoot: fakeRoot,
    }).includes(spec),
  );
  assert.ok(
    selectTools({
      ...base,
      transport: 'stdio',
      scopes: ['write'],
      uploadRoot: fakeRoot,
    }).includes(spec),
  );
  assert.ok(
    !selectTools({ ...base, transport: 'stdio', scopes: ['write'] }).includes(
      spec,
    ),
  );
});

test('resolveUploadRoot: existing directories only, never the file system root, never echoed', async () => {
  const { base, root } = layout('filevora-mcp-root-');
  try {
    writeFileSync(path.join(base, 'file.png'), PNG);
    symlinkSync(root, path.join(base, 'root-link'));
    const resolved = await resolveUploadRoot('root', base);
    assert.equal(resolved.real, root);
    assert.equal(resolved.ino, statSync(root).ino);
    // A symlinked root resolves to its target.
    assert.equal(
      (await resolveUploadRoot(path.join(base, 'root-link'))).real,
      root,
    );
    for (const bad of [
      path.join(base, 'nope'),
      path.join(base, 'file.png'),
      '/',
      `${root}\0x`,
    ]) {
      await assert.rejects(resolveUploadRoot(bad), (error: Error) => {
        assert.equal((error as { code?: string }).code, 'INVALID_CONFIG');
        assert.ok(!error.message.includes(base), 'path echoed');
        return true;
      });
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test(
  'disabled by default; enabled upload round-trips; tenant, authorize, and identity rules hold',
  T,
  async () => {
    const { base, root, outside } = layout('filevora-mcp-upload-');
    const stack = await startLocalStack(base);
    const { files } = stack;
    const uploadRoot = await resolveUploadRoot(root);
    const ctx = { principal: PRINCIPAL };
    try {
      writeFileSync(path.join(root, 'photo.png'), PNG);
      mkdirSync(path.join(root, 'nested', 'deeper'), { recursive: true });
      writeFileSync(path.join(root, 'nested', 'deeper', 'inner.png'), PNG);
      // A symlink inside the root to a file inside the root is allowed.
      symlinkSync(
        path.join(root, 'nested', 'deeper', 'inner.png'),
        path.join(root, 'alias.png'),
      );

      // 1. Disabled by default: identity + write, no root.
      const off = await connectInProcess(runtimeFor(files, undefined));
      try {
        const { tools } = await off.client.listTools();
        assert.ok(!tools.some((tool) => tool.name === 'upload_local_file'));
        await assert.rejects(
          off.client.callTool({
            name: 'upload_local_file',
            arguments: { path: 'photo.png' },
          }),
          /not found/i,
        );
      } finally {
        await off.close();
      }
      // A root over HTTP never registers it either.
      const http = await connectInProcess(
        runtimeFor(files, uploadRoot, { transport: 'http' }),
      );
      try {
        const { tools } = await http.client.listTools();
        assert.ok(!tools.some((tool) => tool.name === 'upload_local_file'));
      } finally {
        await http.close();
      }

      // 2. Enabled: listed with the catalog annotations; uploads round-trip.
      const calls: McpAuthorizeInput[] = [];
      const on = await connectInProcess(
        runtimeFor(files, uploadRoot, {
          authorize: (input) => {
            calls.push(input);
            return true;
          },
        }),
      );
      try {
        const { tools } = await on.client.listTools();
        const listed = tools.find((tool) => tool.name === 'upload_local_file');
        assert.ok(listed);
        assert.equal(listed.annotations?.readOnlyHint, false);
        assert.equal(listed.annotations?.openWorldHint, false);
        assert.ok(!JSON.stringify(tools).includes(root), 'root in tools/list');

        const progress: Array<{ progress: number; total?: number }> = [];
        const result = (await on.client.callTool(
          {
            name: 'upload_local_file',
            arguments: {
              path: 'photo.png',
              attrs: { project: 'apollo' },
              visibility: 'private',
            },
          },
          { onprogress: (update) => progress.push(update) },
        )) as ToolResult;
        assert.notEqual(result.isError, true, firstText(result));
        assert.equal(firstText(result), writeSummaryText('upload_local_file'));
        assert.deepEqual(
          await schemaIssues(spec.outputSchema!, result.structuredContent),
          [],
        );
        const out = result.structuredContent as {
          file: {
            id: string;
            name: string;
            bytes: number;
            mimeType: string;
            uploadState: string;
            attrs: Record<string, string>;
          };
          bytes: number;
        };
        assert.equal(out.bytes, PNG.byteLength);
        assert.equal(out.file.name, 'photo.png');
        assert.equal(out.file.mimeType, 'image/png');
        assert.equal(out.file.uploadState, 'verified');
        assert.equal(out.file.attrs.project, 'apollo');
        assert.equal(progress.at(-1)?.progress, PNG.byteLength);
        assert.equal(progress.at(-1)?.total, PNG.byteLength);
        assert.ok(!JSON.stringify(result).includes(root), 'root in result');
        assert.deepEqual(
          calls.map((call) => [call.operation, call.tool]),
          [['upload.create', 'upload_local_file']],
        );

        // get_file shows the bytes; the content round-trips.
        const got = (await on.client.callTool({
          name: 'get_file',
          arguments: { fileId: out.file.id },
        })) as ToolResult;
        assert.equal(
          (got.structuredContent as { file: { bytes: number } }).file.bytes,
          PNG.byteLength,
        );
        const signed = await files.signUrl(
          out.file.id,
          { baseUrl: 'http://files.app.test/api' },
          ctx,
        );
        const token = /\/content\/([^/?#]+)$/.exec(signed.url)![1]!;
        const opened = await files.openOriginal(token);
        const body =
          opened.body instanceof Uint8Array
            ? opened.body
            : new Uint8Array(await new Response(opened.body).arrayBuffer());
        assert.ok(
          Buffer.from(body).equals(Buffer.from(PNG)),
          'content round-trips',
        );

        // 4. Nested path, an in-root symlink, a custom name, and case-folding.
        for (const [args, name] of [
          [{ path: 'nested/deeper/inner.png' }, 'inner.png'],
          [{ path: './nested//deeper/inner.png' }, 'inner.png'],
          [{ path: 'alias.png' }, 'alias.png'],
          [{ path: 'photo.png', name: 'renamed.png' }, 'renamed.png'],
        ] as const) {
          const ok = (await on.client.callTool({
            name: 'upload_local_file',
            arguments: args,
          })) as ToolResult;
          assert.notEqual(ok.isError, true, `${args.path}: ${firstText(ok)}`);
          assert.equal(
            (ok.structuredContent as { file: { name: string } }).file.name,
            name,
          );
        }
        let caseInsensitive = false;
        try {
          caseInsensitive =
            statSync(path.join(root, 'PHOTO.PNG')).ino ===
            statSync(path.join(root, 'photo.png')).ino;
        } catch {
          caseInsensitive = false;
        }
        const upper = (await on.client.callTool({
          name: 'upload_local_file',
          arguments: { path: 'PHOTO.PNG' },
        })) as ToolResult;
        assert.equal(
          errorCode(upper),
          caseInsensitive ? undefined : 'FILE_NOT_FOUND',
          firstText(upper),
        );

        // A bad display name is refused before anything is read.
        const badName = (await on.client.callTool({
          name: 'upload_local_file',
          arguments: { path: 'photo.png', name: '../..' },
        })) as ToolResult;
        assert.equal(errorCode(badName), 'INVALID_CONFIG');

        // Missing files: FILE_NOT_FOUND, never the path.
        for (const missing of [
          'nope.png',
          'nested/nope/x.png',
          'photo.png/x',
        ]) {
          const gone = (await on.client.callTool({
            name: 'upload_local_file',
            arguments: { path: missing },
          })) as ToolResult;
          assert.equal(errorCode(gone), 'FILE_NOT_FOUND', missing);
          assert.ok(!firstText(gone).includes(missing));
          assert.ok(!firstText(gone).includes(root));
        }
        // Text has no signature: UNSUPPORTED_MIME, and no upload is left.
        writeFileSync(path.join(root, 'notes.txt'), 'hello world\n');
        const before = (await files.list({}, ctx)).items.length;
        const textFile = (await on.client.callTool({
          name: 'upload_local_file',
          arguments: { path: 'notes.txt' },
        })) as ToolResult;
        assert.equal(
          errorCode(textFile),
          'UNSUPPORTED_MIME',
          firstText(textFile),
        );
        assert.equal((await files.list({}, ctx)).items.length, before);
      } finally {
        await on.close();
      }

      // Identity: listed (with the prefix) but MCP_IDENTITY_REQUIRED.
      const anon = await connectInProcess(
        runtimeFor(files, uploadRoot, { identity: null }),
      );
      try {
        const { tools } = await anon.client.listTools();
        assert.match(
          tools.find((tool) => tool.name === 'upload_local_file')
            ?.description ?? '',
          /^Requires a server-configured tenant\./,
        );
        const result = (await anon.client.callTool({
          name: 'upload_local_file',
          arguments: { path: 'photo.png' },
        })) as ToolResult;
        assert.equal(errorCode(result), 'MCP_IDENTITY_REQUIRED');
      } finally {
        await anon.close();
      }

      // authorize deny: FORBIDDEN before any service call.
      let created = 0;
      const restoreCreate = patchMethod(
        files,
        'createUpload',
        (original) =>
          async (...args) => {
            created += 1;
            return original(...args);
          },
      );
      const denied = await connectInProcess(
        runtimeFor(files, uploadRoot, { authorize: () => false }),
      );
      try {
        const result = (await denied.client.callTool({
          name: 'upload_local_file',
          arguments: { path: 'photo.png' },
        })) as ToolResult;
        assert.equal(errorCode(result), 'FORBIDDEN');
        assert.equal(created, 0);
      } finally {
        restoreCreate();
        await denied.close();
      }

      // Removed identity arguments are refused with the hint.
      const strict = await connectInProcess(runtimeFor(files, uploadRoot));
      try {
        for (const name of ['tenantId', 'ownerId', 'env']) {
          const result = (await strict.client.callTool({
            name: 'upload_local_file',
            arguments: { path: 'photo.png', [name]: 'x' },
          })) as ToolResult;
          assert.equal(result.isError, true);
          assert.match(firstText(result), /not tool arguments since Filevora/);
        }
        const long = (await strict.client.callTool({
          name: 'upload_local_file',
          arguments: { path: 'a'.repeat(1025) },
        })) as ToolResult;
        assert.equal(long.isError, true);
        assert.match(firstText(long), /path must have at most 1024/);
      } finally {
        await strict.close();
      }
      // Nothing was ever read from outside.
      writeFileSync(path.join(outside, 'secret.png'), PNG);
    } finally {
      await files.close();
      await stack.closeEmulator();
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test(
  'confinement: every escape attempt is FORBIDDEN with one message and no echo',
  T,
  async () => {
    const { base, root, outside } = layout('filevora-mcp-escape-');
    const stack = await startLocalStack(base);
    const { files } = stack;
    const uploadRoot = await resolveUploadRoot(root);
    const ctx = { principal: PRINCIPAL };
    const socketServer = createServer();
    try {
      writeFileSync(path.join(outside, 'secret.png'), PNG);
      writeFileSync(path.join(base, 'beside.png'), PNG);
      writeFileSync(path.join(root, 'ok.png'), PNG);
      mkdirSync(path.join(root, 'dir'));
      mkdirSync(path.join(root, 'keys'));
      mkdirSync(path.join(root, '.git'));
      writeFileSync(path.join(root, '.git', 'config.png'), PNG);
      writeFileSync(path.join(root, '.env'), PNG);
      writeFileSync(path.join(root, '.env.local'), PNG);
      writeFileSync(path.join(root, 'id_rsa'), PNG);
      writeFileSync(path.join(root, 'keys', 'server.pem'), PNG);
      writeFileSync(path.join(root, 'keys', 'tls.KEY'), PNG);
      writeFileSync(path.join(root, 'keys', 'store.p12'), PNG);
      // Name-rule variants (13.04c review): ignorable code points that HFS+
      // drops when it compares names, suffixed OpenSSH keys, key stores,
      // password databases, and credential files.
      const zwsp = String.fromCodePoint(0x200b);
      const zwnj = String.fromCodePoint(0x200c);
      const wordJoiner = String.fromCodePoint(0x2060);
      const softHyphen = String.fromCodePoint(0xad);
      const ruleNames = [
        `${zwsp}.env`,
        `${zwnj}.env`,
        `${softHyphen}.npmrc`,
        `i${zwnj}d_rsa`,
        `id${wordJoiner}_ed25519`,
        'id_rsa_work',
        'id_ed25519.old',
        'id_ecdsa-backup',
        'AuthKey_TEST.p8',
        'putty.PPK',
        'release.jks',
        'debug.keystore',
        'Vault.kdbx',
        'old.kdb',
        'credentials',
        'Credentials.csv',
        'robot_accessKeys.csv',
      ];
      for (const name of ruleNames) writeFileSync(path.join(root, name), PNG);
      // Symlinks the model did not create but an operator might have left.
      symlinkSync(
        path.join(outside, 'secret.png'),
        path.join(root, 'link.png'),
      );
      symlinkSync(outside, path.join(root, 'outdir'));
      symlinkSync(path.join(root, '.env'), path.join(root, 'innocent.png'));
      symlinkSync(root, path.join(root, 'self'));
      symlinkSync('/dev/zero', path.join(root, 'zero.png'));
      symlinkSync(
        path.join(outside, 'missing.png'),
        path.join(root, 'dangling.png'),
      );
      // A hard link to a file outside the root.
      linkSync(path.join(outside, 'secret.png'), path.join(root, 'hard.png'));
      // A FIFO (opening it for reading would block without O_NONBLOCK).
      const fifo = spawnSync('mkfifo', [path.join(root, 'pipe.png')]);
      const haveFifo = fifo.status === 0;
      // A Unix socket (the path may be too long for the platform limit).
      const socketPath = path.join(root, 's.png');
      const haveSocket = await new Promise<boolean>((resolve) => {
        socketServer.once('error', () => resolve(false));
        socketServer.listen(socketPath, () => resolve(true));
      });

      const fullwidthDot = String.fromCodePoint(0xff0e);
      const attacks = [
        path.join(outside, 'secret.png'),
        '/etc/hosts',
        '../beside.png',
        '../outside/secret.png',
        'dir/../../beside.png',
        'dir/../ok.png',
        'ok.png/..',
        'dir\\..\\..\\beside.png',
        'dir\\ok.png',
        'C:\\Windows\\win.ini',
        'C:/Windows/win.ini',
        'c:ok.png',
        '\\\\server\\share\\x.png',
        '//server/share/x.png',
        'ok.png\0.txt',
        `ok${String.fromCodePoint(1)}.png`,
        `ok.png${String.fromCodePoint(0x0a)}`,
        `${fullwidthDot}${fullwidthDot}/beside.png`,
        `${fullwidthDot}env`,
        '.',
        './',
        '/',
        'dir',
        'dir/',
        'self',
        'link.png',
        'outdir/secret.png',
        'innocent.png',
        'zero.png',
        'dangling.png',
        'hard.png',
        '.env',
        '.ENV.local',
        '.git/config.png',
        'id_rsa',
        'ID_RSA',
        'id_ed25519_sk',
        'keys/server.pem',
        'keys/tls.KEY',
        'keys/store.p12',
        'keys/server.pem.',
        ...ruleNames,
        // Full-width and look-alike forms of refused names (NFKC folds them).
        '．ＥＮＶ',
        '․env',
        'ｉｄ＿ｒｓａ',
        `.${zwsp}git/config.png`,
        ...(haveFifo ? ['pipe.png'] : []),
        ...(haveSocket ? ['s.png'] : []),
      ];
      const created: number[] = [];
      const restoreCreate = patchMethod(
        files,
        'createUpload',
        (original) =>
          async (...args) => {
            created.push(1);
            return original(...args);
          },
      );
      const mcp = await connectInProcess(runtimeFor(files, uploadRoot));
      try {
        const before = (await files.list({}, ctx)).items.length;
        for (const attack of attacks) {
          const started = Date.now();
          const result = (await mcp.client.callTool({
            name: 'upload_local_file',
            arguments: { path: attack },
          })) as ToolResult;
          const text = firstText(result);
          assert.equal(result.isError, true, attack);
          // Missing names inside the root are FILE_NOT_FOUND (none here: every
          // attack names something that exists or is refused lexically).
          assert.equal(text, FORBIDDEN_TEXT, JSON.stringify(attack));
          assert.equal(errorCode(result), 'FORBIDDEN');
          const serialized = JSON.stringify(result);
          for (const secret of [base, root, outside, 'secret.png', 'beside']) {
            assert.ok(!serialized.includes(secret), `${attack}: ${secret}`);
          }
          assert.ok(Date.now() - started < 5_000, `${attack} took too long`);
        }
        assert.equal(created.length, 0, 'no upload session was opened');
        assert.equal((await files.list({}, ctx)).items.length, before);
        // `%2e%2e%2f` is just a (missing) file name: never decoded.
        const encoded = (await mcp.client.callTool({
          name: 'upload_local_file',
          arguments: { path: '%2e%2e%2fbeside.png' },
        })) as ToolResult;
        assert.equal(errorCode(encoded), 'FILE_NOT_FOUND');
        // A missing file below a symlinked directory says nothing about the
        // outside: FORBIDDEN, not FILE_NOT_FOUND.
        const probe = (await mcp.client.callTool({
          name: 'upload_local_file',
          arguments: { path: 'outdir/does-not-exist.png' },
        })) as ToolResult;
        assert.equal(firstText(probe), FORBIDDEN_TEXT);
        // The legitimate file still works next to all of that.
        const ok = (await mcp.client.callTool({
          name: 'upload_local_file',
          arguments: { path: 'ok.png' },
        })) as ToolResult;
        assert.notEqual(ok.isError, true, firstText(ok));
        // The rules are names, not substrings: public keys, look-alike
        // prefixes, and a ZWJ emoji sequence stay allowed.
        const family = `family-${String.fromCodePoint(0x1f468, 0x200d, 0x1f469)}.png`;
        for (const allowed of [
          'id_rsa.pub',
          'id_ed25519_work.pub',
          'credentials-guide.png',
          'my-id_rsa-notes.png',
          family,
        ]) {
          writeFileSync(path.join(root, allowed), PNG);
          const result = (await mcp.client.callTool({
            name: 'upload_local_file',
            arguments: { path: allowed },
          })) as ToolResult;
          // id_rsa.pub is not a PNG by name but its bytes are.
          assert.notEqual(
            result.isError,
            true,
            `${allowed}: ${firstText(result)}`,
          );
        }
      } finally {
        restoreCreate();
        await mcp.close();
      }

      // The root itself replaced after start: refused.
      renameSync(root, `${root}-moved`);
      mkdirSync(root);
      writeFileSync(path.join(root, 'ok.png'), PNG);
      await assert.rejects(openConfined(uploadRoot, 'ok.png', 1_000_000), {
        code: 'FORBIDDEN',
      });
    } finally {
      socketServer.close();
      await files.close();
      await stack.closeEmulator();
      rmSync(base, { recursive: true, force: true });
    }
  },
);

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
