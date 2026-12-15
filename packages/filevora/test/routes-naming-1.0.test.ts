import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { createFilesHandler } from '../dist/http/index.js';
import { matchRoute } from '../dist/http/route-table.js';
import { createTestFiles } from '../dist/testing/index.js';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const PKG_DIR = path.resolve(import.meta.dirname, '..');

test('route ordering: /uploads/direct matches direct-upload before /uploads/:uploadId', () => {
  const direct = matchRoute('POST', '/uploads/direct');
  assert.equal(direct?.name, 'direct-upload');
  assert.equal(direct?.operation, 'upload.create');

  const directComplete = matchRoute('POST', '/uploads/direct/upl_123/complete');
  assert.equal(directComplete?.name, 'direct-complete');
  assert.equal(directComplete?.uploadId, 'upl_123');

  const getUpload = matchRoute('GET', '/uploads/upl_123');
  assert.equal(getUpload?.name, 'get-upload');
  assert.equal(getUpload?.uploadId, 'upl_123');

  assert.equal(matchRoute('GET', '/assets'), null);
  assert.equal(matchRoute('POST', '/sessions'), null);
  assert.equal(matchRoute('POST', '/pdf/merge'), null);
  assert.equal(matchRoute('POST', '/files/merge-pdf')?.name, 'pdf-merge');
  assert.equal(matchRoute('POST', '/files/from-url')?.name, 'from-url');
});

test('route ordering: /jobs/retry does not collide with /jobs/:jobId', () => {
  assert.equal(matchRoute('POST', '/jobs/retry')?.name, 'retry-jobs');
  assert.equal(matchRoute('POST', '/jobs/retry')?.operation, 'jobs.retry.bulk');
  assert.equal(matchRoute('GET', '/jobs')?.name, 'list-jobs');
  assert.equal(matchRoute('GET', '/jobs/job_abc')?.name, 'get-job');
  assert.equal(matchRoute('GET', '/jobs/job_abc')?.jobId, 'job_abc');
  assert.equal(matchRoute('POST', '/jobs/job_abc/retry')?.name, 'retry-job');
  assert.equal(matchRoute('POST', '/jobs/job_abc/cancel')?.name, 'cancel-job');
  assert.equal(matchRoute('GET', '/events')?.name, 'list-events');
  assert.equal(matchRoute('GET', '/events/stream')?.name, 'stream-events');
  assert.equal(matchRoute('GET', '/events/stream')?.operation, 'events.read');
  assert.equal(
    matchRoute('POST', '/files/file_abc/reprocess')?.name,
    'reprocess',
  );
});

test('route ordering: bulk and archive static paths do not collide with /files/:fileId', () => {
  assert.equal(matchRoute('POST', '/files/bulk/trash')?.name, 'bulk-trash');
  assert.equal(
    matchRoute('POST', '/files/bulk/library-hidden')?.name,
    'bulk-library-hidden',
  );
  assert.equal(matchRoute('POST', '/files/archive')?.name, 'create-archive');
  assert.equal(
    matchRoute('POST', '/files/archive')?.operation,
    'archive.create',
  );
  assert.equal(matchRoute('GET', '/bulk/blk_abc')?.name, 'get-bulk');
  assert.equal(matchRoute('GET', '/bulk/blk_abc')?.bulkId, 'blk_abc');
  assert.equal(matchRoute('GET', '/archives/arc_abc')?.name, 'get-archive');
  assert.equal(matchRoute('GET', '/archives/arc_abc')?.archiveId, 'arc_abc');
  assert.equal(
    matchRoute('POST', '/archives/arc_abc/cancel')?.name,
    'cancel-archive',
  );
  assert.equal(matchRoute('POST', '/files/file_abc/trash')?.name, 'trash');
});

test('route ordering: static trash paths do not collide with /files/:fileId', () => {
  assert.equal(matchRoute('POST', '/files/trash')?.name, 'trash-many');
  assert.equal(matchRoute('POST', '/files/trash')?.operation, 'file.trash');
  assert.equal(matchRoute('POST', '/files/restore')?.name, 'restore-many');
  assert.equal(matchRoute('POST', '/files/restore')?.operation, 'file.restore');
  assert.equal(matchRoute('POST', '/trash/empty')?.name, 'empty-trash');
  assert.equal(matchRoute('POST', '/trash/empty')?.operation, 'trash.empty');

  const trashOne = matchRoute('POST', '/files/file_abc/trash');
  assert.equal(trashOne?.name, 'trash');
  assert.equal(trashOne?.fileId, 'file_abc');
  assert.equal(trashOne?.operation, 'file.trash');

  const restoreOne = matchRoute('POST', '/files/file_abc/restore');
  assert.equal(restoreOne?.name, 'restore');
  assert.equal(restoreOne?.fileId, 'file_abc');
  assert.equal(restoreOne?.operation, 'file.restore');

  const purgeOne = matchRoute('POST', '/files/file_abc/purge');
  assert.equal(purgeOne?.name, 'purge');
  assert.equal(purgeOne?.fileId, 'file_abc');
  assert.equal(purgeOne?.operation, 'file.purge');

  assert.equal(matchRoute('DELETE', '/files/file_abc')?.name, 'delete');
  assert.equal(
    matchRoute('DELETE', '/files/file_abc')?.operation,
    'file.delete',
  );
  assert.equal(matchRoute('GET', '/files')?.name, 'list');
});

test('route ordering: GET /files/duplicates matches the report, not :fileId', () => {
  assert.equal(
    matchRoute('GET', '/files/duplicates')?.name,
    'duplicate-report',
  );
  assert.equal(
    matchRoute('GET', '/files/duplicates')?.operation,
    'dedup.report',
  );
  const perFile = matchRoute('GET', '/files/file_abc/duplicates');
  assert.equal(perFile?.name, 'find-duplicates');
  assert.equal(perFile?.fileId, 'file_abc');
  assert.equal(perFile?.operation, 'file.read');
});

test('route ordering: HLS routes do not collide with /content/:token or /public/:fileId/:version', async () => {
  // Token routes are matched by the handler, not matchRoute.
  assert.equal(matchRoute('GET', '/content/hls/x/master.m3u8'), null);
  assert.equal(matchRoute('GET', '/public/f/hls/master.m3u8'), null);
  const harness = await createTestFiles();
  try {
    const seen: string[] = [];
    const files = new Proxy(harness.files, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (
          typeof prop === 'string' &&
          [
            'openHlsPrivate',
            'openHlsPublic',
            'openOriginal',
            'openArchiveStream',
            'openPublic',
          ].includes(prop) &&
          typeof value === 'function'
        ) {
          return (...args: unknown[]) => {
            seen.push(prop);
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const handler = createFilesHandler({
      files,
      authenticate: async () => null,
      authorize: async () => true,
      policy: async () => ({}),
    });
    const route = async (path: string) => {
      seen.length = 0;
      const response = await handler(new Request(`http://localhost${path}`));
      return { status: response.status, seen: [...seen] };
    };
    const token = 'a'.repeat(30) + '.' + 'b'.repeat(43);
    assert.deepEqual((await route(`/content/hls/${token}/master.m3u8`)).seen, [
      'openHlsPrivate',
    ]);
    assert.deepEqual(
      (await route(`/content/hls/${token}/360p/seg_00000.m4s`)).seen,
      ['openHlsPrivate'],
    );
    // A malformed HLS path never reaches /content/:token.
    assert.deepEqual((await route('/content/hls/short/master.m3u8')).seen, []);
    assert.deepEqual((await route(`/content/${token}`)).seen, ['openOriginal']);
    assert.deepEqual((await route(`/content/archive/${token}`)).seen, [
      'openArchiveStream',
    ]);
    assert.deepEqual((await route('/public/f/hls/master.m3u8')).seen, [
      'openHlsPublic',
    ]);
    assert.deepEqual((await route('/public/f/hls/360p/index.m3u8')).seen, [
      'openHlsPublic',
    ]);
    // The bare `/public/{id}/hls` stays on the version route (302 only for
    // a real HLS package; a missing file is DELIVERY_PRIVATE as before).
    const bare = await route('/public/f/hls');
    assert.equal(bare.status, 403);
    assert.deepEqual(bare.seen, ['openPublic']);
    assert.deepEqual((await route('/public/f/thumbnail')).seen, ['openPublic']);
    assert.deepEqual((await route('/public/f/_original')).seen, ['openPublic']);
  } finally {
    await harness.close();
  }
});

test('POST /trash/empty is gated only by authorize (no handler disable flag)', async () => {
  const harness = await createTestFiles();
  try {
    const seen: string[] = [];
    const handler = createFilesHandler({
      files: harness.files,
      authenticate: async () => ({ id: 'admin_1', tenantId: 't_1' }),
      authorize: async ({ operation }) => {
        seen.push(operation);
        return operation !== 'trash.empty';
      },
      policy: async () => ({}),
    });
    const denied = await handler(
      new Request('http://localhost/trash/empty', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      }),
    );
    assert.equal(denied.status, 403);
    assert.ok(seen.includes('trash.empty'));

    const allowedHandler = createFilesHandler({
      files: harness.files,
      authenticate: async () => ({ id: 'admin_1', tenantId: 't_1' }),
      authorize: async () => true,
      policy: async () => ({}),
    });
    const allowed = await allowedHandler(
      new Request('http://localhost/trash/empty', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      }),
    );
    assert.equal(allowed.status, 200);
    const body = (await allowed.json()) as { dryRun?: boolean };
    assert.equal(body.dryRun, true);
  } finally {
    await harness.close();
  }
});

test('POST /retention/cleanup is gated by allowRetentionCleanup (default false)', async () => {
  const harness = await createTestFiles();
  try {
    const baseOptions = {
      files: harness.files,
      authenticate: async () => ({ id: 'admin_1', tenantId: 't_1' }),
      authorize: async () => true,
      policy: async () => ({}),
    };

    const blockedHandler = createFilesHandler(baseOptions);
    const blocked = await blockedHandler(
      new Request('http://localhost/retention/cleanup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      }),
    );
    assert.equal(blocked.status, 403);
    const blockedBody = (await blocked.json()) as { code?: string };
    assert.equal(blockedBody.code, 'FORBIDDEN');

    const allowedHandler = createFilesHandler({
      ...baseOptions,
      allowRetentionCleanup: true,
    });
    const allowed = await allowedHandler(
      new Request('http://localhost/retention/cleanup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      }),
    );
    assert.equal(allowed.status, 200);
  } finally {
    await harness.close();
  }
});

test('public docs contain zero legacy routes, payload fields, or error codes', () => {
  const docFiles = [
    'README.md',
    'llms.txt',
    'llms-full.txt',
    'filevora.integration.json',
    'skills/filevora/SKILL.md',
    'docs/agents/capabilities.hand.json',
    'docs/agents/capabilities.json',
    'schemas/openapi.json',
  ];
  const forbidden = [
    /\/sessions\b/,
    /\/assets\/from-url/,
    /\/pdf\/merge/,
    /\bASSET_NOT_FOUND\b/,
    /\bUPLOAD_SESSION_EXPIRED\b/,
    /\bcreateUploadSession\b/,
    /\buseAssetProgress\b/,
    /\bsemantic_search_assets\b/,
    /\bAssetInfo\b/,
    /\bAssetVersionInfo\b/,
    /\bAssetKind\b/,
    /\bAssetProcessingStatus\b/,
    /\bAssetTransform\b/,
    /\bCreateSessionInput\b/,
    /\bMultipartSession\b/,
    /\bassetTransformSchema\b/,
    /\bFILEVORA_UPLOAD_SESSION_TTL_SECONDS\b/,
    /\bFILEVORA_DESCRIBE_ASSETS\b/,
  ];
  for (const rel of docFiles) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const pattern of forbidden) {
      assert.equal(
        pattern.test(text),
        false,
        `Found forbidden legacy token ${pattern} in ${rel}`,
      );
    }
  }
});

/**
 * Legitimate AWS STS naming exceptions in the public TypeScript surface.
 * Every other exported type, interface, function, or public property name
 * must avoid `Asset` and `Session` (case-insensitive) in 1.0+.
 */
const PUBLIC_DTS_NAMING_ALLOWLIST = new Set<string>(['sessionToken']);

test('public exported .d.ts surface contains no Asset or Session identifiers outside allowlist', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8'),
  ) as {
    exports: Record<string, { types?: string }>;
  };

  const entryFiles = Object.values(pkg.exports)
    .map((entry) => entry.types)
    .filter((rel): rel is string => typeof rel === 'string')
    .map((rel) => path.resolve(PKG_DIR, rel));

  assert.ok(entryFiles.length > 0, 'expected package.json exports with types');

  const program = ts.createProgram(entryFiles, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    skipLibCheck: true,
    strict: true,
  });
  const checker = program.getTypeChecker();
  const distPrefix = path.resolve(PKG_DIR, 'dist') + path.sep;
  const forbidden = /asset|session/i;
  const violations = new Set<string>();
  const seenAllowlisted = new Set<string>();
  const visitedTypes = new Set<ts.Type>();

  function isFromPackageDist(symbol: ts.Symbol | undefined): boolean {
    const decls = symbol?.getDeclarations();
    if (!decls || decls.length === 0) return false;
    return decls.some((decl) =>
      path.resolve(decl.getSourceFile().fileName).startsWith(distPrefix),
    );
  }

  function isPrivateOrProtected(symbol: ts.Symbol): boolean {
    const decls = symbol.getDeclarations();
    if (!decls || decls.length === 0) return false;
    return decls.every((decl) => {
      const flags = ts.getCombinedModifierFlags(decl as ts.Declaration);
      return Boolean(
        flags & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected),
      );
    });
  }

  function checkName(name: string, context: string): void {
    if (!name || name.startsWith('__')) return;
    if (PUBLIC_DTS_NAMING_ALLOWLIST.has(name)) {
      seenAllowlisted.add(name);
      return;
    }
    if (forbidden.test(name)) {
      violations.add(`${context}: ${name}`);
    }
  }

  function visitType(type: ts.Type, context: string): void {
    if (visitedTypes.has(type)) return;
    visitedTypes.add(type);

    const symbol = type.aliasSymbol ?? type.getSymbol();
    if (symbol) {
      if (!isFromPackageDist(symbol)) {
        // Still inspect type arguments (e.g. Promise<FileRecord>, Record<string, FileVersionInfo>)
        if (type.flags & ts.TypeFlags.Object) {
          const objType = type as ts.ObjectType;
          if (objType.objectFlags & ts.ObjectFlags.Reference) {
            for (const arg of checker.getTypeArguments(
              objType as ts.TypeReference,
            )) {
              visitType(arg, context);
            }
          }
        }
        if (type.aliasTypeArguments) {
          for (const arg of type.aliasTypeArguments) {
            visitType(arg, context);
          }
        }
        return;
      }
      checkName(symbol.getName(), `${context} (type)`);
    }

    if (type.isUnionOrIntersection()) {
      for (const member of type.types) {
        visitType(member, context);
      }
      return;
    }

    if (type.flags & ts.TypeFlags.Object) {
      const objType = type as ts.ObjectType;
      if (objType.objectFlags & ts.ObjectFlags.Reference) {
        for (const arg of checker.getTypeArguments(
          objType as ts.TypeReference,
        )) {
          visitType(arg, context);
        }
      }
    }
    if (type.aliasTypeArguments) {
      for (const arg of type.aliasTypeArguments) {
        visitType(arg, context);
      }
    }

    for (const prop of type.getProperties()) {
      if (isPrivateOrProtected(prop)) continue;
      if (!isFromPackageDist(prop)) continue;
      const propName = prop.getName();
      checkName(propName, `${context}.${propName}`);
      const propDecl = prop.valueDeclaration ?? prop.getDeclarations()?.[0];
      if (propDecl) {
        visitType(
          checker.getTypeOfSymbolAtLocation(prop, propDecl),
          `${context}.${propName}`,
        );
      }
    }

    for (const sig of type.getCallSignatures()) {
      for (const param of sig.getParameters()) {
        const paramDecl =
          param.valueDeclaration ?? param.getDeclarations()?.[0];
        if (paramDecl) {
          visitType(
            checker.getTypeOfSymbolAtLocation(param, paramDecl),
            `${context}(${param.getName()})`,
          );
        }
      }
      visitType(sig.getReturnType(), `${context}()`);
    }

    const stringIndex = type.getStringIndexType();
    if (stringIndex) visitType(stringIndex, `${context}[string]`);
    const numberIndex = type.getNumberIndexType();
    if (numberIndex) visitType(numberIndex, `${context}[number]`);
  }

  for (const entryFile of entryFiles) {
    const sourceFile = program.getSourceFile(entryFile);
    assert.ok(sourceFile, `missing built declaration file ${entryFile}`);
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
    if (!moduleSymbol) continue;
    const relEntry = path.relative(PKG_DIR, entryFile);

    for (const exported of checker.getExportsOfModule(moduleSymbol)) {
      const exportName = exported.getName();
      checkName(exportName, `${relEntry}#${exportName}`);
      const target =
        exported.flags & ts.SymbolFlags.Alias
          ? checker.getAliasedSymbol(exported)
          : exported;
      const decl = target.valueDeclaration ?? target.getDeclarations()?.[0];
      if (decl) {
        visitType(
          checker.getTypeOfSymbolAtLocation(target, decl),
          `${relEntry}#${exportName}`,
        );
      }
      visitType(
        checker.getDeclaredTypeOfSymbol(target),
        `${relEntry}#${exportName}`,
      );
    }
  }

  assert.ok(
    visitedTypes.size > 50,
    'expected to walk the full public type graph',
  );
  assert.ok(
    seenAllowlisted.has('sessionToken'),
    'expected walker to reach storage.s3.sessionToken',
  );
  assert.deepEqual([...violations].sort(), []);
});
