import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  linkSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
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
import type { McpAuthorizeInput } from '../dist/mcp/types.js';
import { startLocalStack } from './local-stack.ts';
import { connectInProcess, firstText, schemaIssues } from './mcp-helpers.ts';
import { PNG } from './usage-helpers.ts';
import {
  errorCode,
  FORBIDDEN_TEXT,
  layout,
  patchMethod,
  PRINCIPAL,
  runtimeFor,
  T,
  type ToolResult,
} from './mcp-upload-local-helpers.ts';

const spec: McpToolSpec = MCP_TOOL_SPECS.find(
  (item) => item.name === 'upload_local_file',
)!;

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
