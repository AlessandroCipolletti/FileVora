import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileSdkError } from '../dist/errors/error.js';
import { openMysql } from '../dist/metadata/mysql-sql.js';
import { openPostgres } from '../dist/metadata/postgres-sql.js';
import { openSqlite } from '../dist/metadata/sqlite.js';
import type { Files } from '../dist/server/index.js';
import { samplePdf } from '../dist/testing/index.js';
import { startLocalStack, type LocalStack } from './local-stack.ts';
import {
  assertQuotaContext,
  expectRejectsCode,
  PNG,
  uploadPng,
} from './usage-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };

async function listenPng(): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = createServer((_req, res) => {
    res.writeHead(200, {
      'content-type': 'image/png',
      'content-length': String(PNG.byteLength),
    });
    res.end(PNG);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/dot.png`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

test('6 quota enforced on every creation path with details', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-quota-paths-'));
  const remote = await listenPng();
  const stack = await startLocalStack(dir, {
    defaults: { tenantQuotaBytes: PNG.byteLength },
    processing: { mode: 'sync', spawn: 'never' },
    remote: {
      allowPrivate: true,
      allowedPorts: [
        new URL(remote.url).port ? Number(new URL(remote.url).port) : 80,
      ],
      connectTimeoutMs: 1000,
      timeoutMs: 3000,
      maxRedirects: 1,
      maxBytes: 1024 * 1024,
    },
  });
  try {
    // Fill the quota with one verified PNG.
    await uploadPng(stack.files, principal, { filename: 'fill.png' });

    const chunked = await expectRejectsCode(
      stack.files.createUpload(
        {
          filename: 'chunked.png',
          mimeType: 'image/png',
          bytes: PNG.byteLength,
        },
        { principal },
      ),
      'QUOTA_EXCEEDED',
    );
    assertQuotaContext(chunked);

    const directGrant = await expectRejectsCode(
      stack.files.createDirectUpload(
        {
          filename: 'direct.png',
          mimeType: 'image/png',
          bytes: PNG.byteLength,
          mode: 'single',
        },
        { principal },
      ),
      'QUOTA_EXCEEDED',
    );
    assertQuotaContext(directGrant);

    const text = await expectRejectsCode(
      stack.files.createTextFile(
        { text: 'x'.repeat(PNG.byteLength + 1), name: 'big.txt' },
        { principal },
      ),
      'QUOTA_EXCEEDED',
    );
    assertQuotaContext(text);

    // Direct completion: grant under a high policy, then complete under a tight one.
    const roomy = await startLocalStack(path.join(dir, 'roomy'), {
      processing: { mode: 'sync', spawn: 'never' },
    });
    try {
      const grant = await roomy.files.createDirectUpload(
        {
          filename: 'complete.png',
          mimeType: 'image/png',
          bytes: PNG.byteLength,
          mode: 'single',
        },
        {
          principal,
          policy: { tenantQuotaBytes: null },
        },
      );
      assert.ok(grant.url);
      const put = await fetch(grant.url, {
        method: 'PUT',
        headers: grant.headers,
        body: PNG,
      });
      assert.equal(put.status, 200, await put.text());
      const completeErr = await expectRejectsCode(
        roomy.files.completeDirectUpload(
          grant.uploadId,
          {},
          {
            principal,
            policy: { tenantQuotaBytes: 0 },
          },
        ),
        'QUOTA_EXCEEDED',
      );
      assertQuotaContext(completeErr);
    } finally {
      await roomy.files.close();
      await roomy.closeEmulator();
    }

    // URL import fails asynchronously with QUOTA_EXCEEDED once size is known.
    const imported = await stack.files.createFromUrl(
      { url: remote.url },
      { principal },
    );
    const started = Date.now();
    let importError: string | undefined;
    while (Date.now() - started < 4000) {
      const row = await stack.files.get(imported.id, { principal });
      if (row.uploadState === 'expired' || row.processingState === 'failed') {
        importError = row.metadata.filevoraImportError;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(importError, 'QUOTA_EXCEEDED');
    const failedImport = await stack.files.get(imported.id, { principal });
    assert.equal(failedImport.bytes, 0);
    assert.equal(failedImport.uploadState, 'expired');
    assert.equal(
      Number(failedImport.metadata.filevoraQuotaLimitBytes),
      PNG.byteLength,
    );
    assert.equal(typeof failedImport.metadata.filevoraQuotaUsedBytes, 'string');
    assert.equal(
      typeof failedImport.metadata.filevoraQuotaRequestedBytes,
      'string',
    );
    assert.equal(failedImport.metadata.filevoraQuotaScope, 'tenant');
    const afterImport = await stack.files.getUsage(
      { principal },
      { fresh: true },
    );
    assert.equal(afterImport.quota.usedBytes, PNG.byteLength);
    assert.equal(afterImport.storage.pendingBytes, 0);

    // Transform replace:false creates a new counted original.
    const transformDir = mkdtempSync(path.join(tmpdir(), 'filevora-quota-xf-'));
    const transformStack = await startLocalStack(transformDir, {
      defaults: { tenantQuotaBytes: PNG.byteLength },
      processing: { mode: 'sync', spawn: 'never' },
    });
    try {
      const source = await uploadPng(transformStack.files, principal, {
        filename: 'src.png',
      });
      const xf = await expectRejectsCode(
        transformStack.files.transform(
          source.id,
          {
            replace: false,
            operations: [{ op: 'image.resize', width: 8, height: 8 }],
          },
          { principal },
        ),
        'QUOTA_EXCEEDED',
      );
      assertQuotaContext(xf);
    } finally {
      await transformStack.files.close();
      await transformStack.closeEmulator();
      rmSync(transformDir, { recursive: true, force: true });
    }
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    await remote.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Two uploads that fit only one: exactly one succeeds.
 * SQLite serializes on one connection; the test below is sequential and
 * documents the remaining multi-process file-lock window.
 * Postgres and MySQL race two FileService connections.
 */
async function sequentialTwoUploads(files: Files): Promise<void> {
  const first = await files.createUpload(
    {
      filename: `seq-a-${Date.now()}.png`,
      mimeType: 'image/png',
      bytes: PNG.byteLength,
    },
    { principal },
  );
  assert.ok(first.id);
  await expectRejectsCode(
    files.createUpload(
      {
        filename: `seq-b-${Date.now()}.png`,
        mimeType: 'image/png',
        bytes: PNG.byteLength,
      },
      { principal },
    ),
    'QUOTA_EXCEEDED',
  );
}

async function assertOneUploadWins(left: Files, right: Files): Promise<void> {
  const results = await Promise.allSettled([
    left.createUpload(
      {
        filename: `race-a-${Date.now()}.png`,
        mimeType: 'image/png',
        bytes: PNG.byteLength,
      },
      { principal },
    ),
    right.createUpload(
      {
        filename: `race-b-${Date.now()}.png`,
        mimeType: 'image/png',
        bytes: PNG.byteLength,
      },
      { principal },
    ),
  ]);
  const ok = results.filter((result) => result.status === 'fulfilled');
  const failed = results.filter((result) => result.status === 'rejected');
  assert.equal(ok.length, 1, 'exactly one upload should succeed');
  assert.equal(failed.length, 1, 'exactly one upload should fail');
  const reason = (failed[0] as PromiseRejectedResult).reason;
  assert.ok(
    reason instanceof FileSdkError,
    `expected FileSdkError, got ${String(reason)}`,
  );
  assert.equal(reason.code, 'QUOTA_EXCEEDED');
  assertQuotaContext(reason);
}

async function closeStack(stack: LocalStack): Promise<void> {
  await stack.files.close();
  await stack.closeEmulator();
}

test('7 concurrency: only one of two uploads that fit one succeeds (sqlite)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-quota-race-sqlite-'));
  const stack = await startLocalStack(dir, {
    defaults: { tenantQuotaBytes: PNG.byteLength },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    await sequentialTwoUploads(stack.files);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('7 concurrency: two connections cannot both pass (postgres)', async (t) => {
  const url = process.env.FILEVORA_POSTGRES_URL;
  if (!url) {
    t.skip('FILEVORA_POSTGRES_URL is not set');
    return;
  }
  const schema = `filevora_quota_race_${Date.now()}_${process.pid}`;
  const options = {
    database: { url, schema },
    defaults: { tenantQuotaBytes: PNG.byteLength },
    processing: { mode: 'sync' as const, spawn: 'never' as const },
  };
  const dirA = mkdtempSync(path.join(tmpdir(), 'filevora-quota-race-pg-a-'));
  const dirB = mkdtempSync(path.join(tmpdir(), 'filevora-quota-race-pg-b-'));
  const left = await startLocalStack(dirA, options);
  const right = await startLocalStack(dirB, options);
  try {
    await left.files.getUsage({ principal }, { fresh: true });
    await right.files.getUsage({ principal }, { fresh: true });
    await assertOneUploadWins(left.files, right.files);
  } finally {
    await closeStack(left);
    await closeStack(right);
    const cleanup = await openPostgres(url, 'public');
    try {
      await cleanup.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await cleanup.close();
    }
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('7 concurrency: two connections cannot both pass (mysql)', async (t) => {
  const baseUrl = process.env.FILEVORA_MYSQL_URL;
  if (!baseUrl) {
    t.skip('FILEVORA_MYSQL_URL is not set');
    return;
  }
  const dbName = `fv_quota_race_${Date.now()}_${process.pid}`.slice(0, 64);
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${dbName}`;
  const isolatedUrl = parsed.toString();
  const admin = await openMysql(baseUrl);
  try {
    await admin.exec(`CREATE DATABASE \`${dbName}\``);
  } finally {
    await admin.close();
  }

  const options = {
    database: { url: isolatedUrl },
    defaults: { tenantQuotaBytes: PNG.byteLength },
    processing: { mode: 'sync' as const, spawn: 'never' as const },
  };
  const dirA = mkdtempSync(path.join(tmpdir(), 'filevora-quota-race-mysql-a-'));
  const dirB = mkdtempSync(path.join(tmpdir(), 'filevora-quota-race-mysql-b-'));
  const left = await startLocalStack(dirA, options);
  const right = await startLocalStack(dirB, options);
  try {
    await left.files.getUsage({ principal }, { fresh: true });
    await right.files.getUsage({ principal }, { fresh: true });
    await assertOneUploadWins(left.files, right.files);
  } finally {
    await closeStack(left);
    await closeStack(right);
    const cleanup = await openMysql(baseUrl);
    try {
      await cleanup.exec(`DROP DATABASE IF EXISTS \`${dbName}\``);
    } finally {
      await cleanup.close();
    }
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('9 enforcement ignores the usage cache', async () => {
  const cachePrincipal = { id: 'user-cache', tenantId: 'tenant-quota-cache' };
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-quota-nocache-'));
  const stack = await startLocalStack(dir, {
    defaults: { tenantQuotaBytes: PNG.byteLength },
    usage: { cacheTtlSeconds: 120 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    await uploadPng(stack.files, cachePrincipal);
    const cached = await stack.files.getUsage({ principal: cachePrincipal });
    assert.equal(cached.cached, false);
    const hit = await stack.files.getUsage({ principal: cachePrincipal });
    assert.equal(hit.cached, true);
    // Stale-looking cache must not let a second upload through.
    await expectRejectsCode(
      stack.files.createUpload(
        {
          filename: 'blocked.png',
          mimeType: 'image/png',
          bytes: PNG.byteLength,
        },
        { principal: cachePrincipal },
      ),
      'QUOTA_EXCEEDED',
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('failed URL import drops bytes that were reserved before the download failed', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-quota-import-bytes-'));
  let release:
    ((response: import('node:http').ServerResponse) => void) | undefined;
  const pending = new Promise<import('node:http').ServerResponse>((resolve) => {
    release = resolve;
  });
  const server = createServer((_req, response) => {
    release?.(response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const stack = await startLocalStack(dir, {
    usage: { cacheTtlSeconds: 0 },
    processing: { mode: 'sync', spawn: 'never' },
    remote: {
      allowPrivate: true,
      allowedPorts: [port],
      connectTimeoutMs: 1000,
      timeoutMs: 8000,
      maxRedirects: 0,
      maxBytes: 1024 * 1024,
    },
  });
  try {
    const imported = await stack.files.createFromUrl(
      { url: `http://127.0.0.1:${port}/held.bin` },
      { principal },
    );
    const response = await pending;
    const raw = openSqlite(path.join(dir, 'meta.sqlite'));
    try {
      await raw.run(`UPDATE filevora_assets SET bytes = ? WHERE id = ?`, [
        50_000,
        imported.id,
      ]);
    } finally {
      await raw.close();
    }
    response.writeHead(500);
    response.end();
    const started = Date.now();
    let failed = false;
    while (Date.now() - started < 4000) {
      const row = await stack.files.get(imported.id, { principal });
      if (row.uploadState === 'expired') {
        assert.equal(row.bytes, 0);
        assert.equal(row.metadata.filevoraImportError, 'REMOTE_URL_BLOCKED');
        failed = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(failed, true);
    const usage = await stack.files.getUsage({ principal }, { fresh: true });
    assert.equal(usage.quota.usedBytes, 0);
    assert.equal(usage.storage.pendingBytes, 0);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('owner quota is enforced while the tenant quota still has room', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-quota-owner-'));
  const stack = await startLocalStack(dir, {
    defaults: { tenantQuotaBytes: PNG.byteLength * 10 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  const policy = {
    tenantQuotaBytes: PNG.byteLength * 10,
    ownerQuotaBytes: PNG.byteLength,
  };
  try {
    await uploadPng(stack.files, principal, { policy });
    const error = await expectRejectsCode(
      stack.files.createUpload(
        {
          filename: 'second.png',
          mimeType: 'image/png',
          bytes: PNG.byteLength,
        },
        { principal, policy },
      ),
      'QUOTA_EXCEEDED',
    );
    assert.equal(error.context?.scope, 'owner');
    assertQuotaContext(error);
  } finally {
    await closeStack(stack);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('merge and split that create originals throw QUOTA_EXCEEDED with details', async () => {
  const pdf = await samplePdf();
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-quota-pdf-'));
  const stack = await startLocalStack(dir, {
    defaults: { tenantQuotaBytes: pdf.byteLength * 2 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const upload = async (name: string) => {
      const session = await stack.files.createUpload(
        {
          filename: name,
          mimeType: 'application/pdf',
          bytes: pdf.byteLength,
        },
        { principal },
      );
      await stack.files.writePart(session.id, 1, pdf, { principal });
      return stack.files.completeUpload(session.id, {}, { principal });
    };
    const left = await upload('left.pdf');
    const right = await upload('right.pdf');
    const merge = await expectRejectsCode(
      stack.files.mergePdfs([left.id, right.id], { principal }),
      'QUOTA_EXCEEDED',
    );
    assertQuotaContext(merge);

    const splitDir = mkdtempSync(path.join(tmpdir(), 'filevora-quota-split-'));
    const splitStack = await startLocalStack(splitDir, {
      defaults: { tenantQuotaBytes: pdf.byteLength },
      processing: { mode: 'sync', spawn: 'never' },
    });
    try {
      const session = await splitStack.files.createUpload(
        {
          filename: 'doc.pdf',
          mimeType: 'application/pdf',
          bytes: pdf.byteLength,
        },
        { principal },
      );
      await splitStack.files.writePart(session.id, 1, pdf, { principal });
      const source = await splitStack.files.completeUpload(
        session.id,
        {},
        { principal },
      );
      const split = await expectRejectsCode(
        splitStack.files.splitPdf(source.id, [[1], [2]], { principal }),
        'QUOTA_EXCEEDED',
      );
      assertQuotaContext(split);
    } finally {
      await closeStack(splitStack);
      rmSync(splitDir, { recursive: true, force: true });
    }
  } finally {
    await closeStack(stack);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('version presets are not blocked when the tenant quota is full', async () => {
  const pdf = await samplePdf();
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-quota-versions-'));
  const stack = await startLocalStack(dir, {
    defaults: { tenantQuotaBytes: pdf.byteLength },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const session = await stack.files.createUpload(
      {
        filename: 'doc.pdf',
        mimeType: 'application/pdf',
        bytes: pdf.byteLength,
        preset: 'pdf-text',
      },
      { principal },
    );
    await stack.files.writePart(session.id, 1, pdf, { principal });
    const record = await stack.files.completeUpload(
      session.id,
      {},
      { principal },
    );
    const launched = await stack.files.transform(
      record.id,
      { preset: 'pdf-text' },
      { principal },
    );
    assert.equal(launched.launched, true);
    assert.equal(launched.fileId, record.id);
    const usage = await stack.files.getUsage({ principal }, { fresh: true });
    assert.equal(usage.quota.usedBytes, pdf.byteLength);
  } finally {
    await closeStack(stack);
    rmSync(dir, { recursive: true, force: true });
  }
});
