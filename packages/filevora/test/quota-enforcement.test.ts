import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileSdkError } from '../dist/errors/error.js';
import { openMysql } from '../dist/metadata/mysql-sql.js';
import { openPostgres } from '../dist/metadata/postgres-sql.js';
import type { Files } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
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
 * SQLite serializes on one connection; still assert second fails after first reserves.
 * Postgres/MySQL run a true parallel race.
 */
async function raceTwoUploads(files: Files): Promise<void> {
  // Open the shared SQL connection before racing. A parallel db() init can
  // otherwise hand each call its own Postgres/MySQL client and skip the
  // single-connection queue that serializes transactions.
  await files.getUsage({ principal }, { fresh: true });
  const results = await Promise.allSettled([
    files.createUpload(
      {
        filename: `race-a-${Date.now()}.png`,
        mimeType: 'image/png',
        bytes: PNG.byteLength,
      },
      { principal },
    ),
    files.createUpload(
      {
        filename: `race-b-${Date.now()}.png`,
        mimeType: 'image/png',
        bytes: PNG.byteLength,
      },
      { principal },
    ),
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled');
  const failed = results.filter((r) => r.status === 'rejected');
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

test('7 concurrency: only one of two parallel uploads succeeds (postgres)', async (t) => {
  const url = process.env.FILEVORA_POSTGRES_URL;
  if (!url) {
    t.skip('FILEVORA_POSTGRES_URL is not set');
    return;
  }
  const schema = `filevora_quota_race_${Date.now()}_${process.pid}`;
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-quota-race-pg-'));
  const stack = await startLocalStack(dir, {
    database: { url, schema },
    defaults: { tenantQuotaBytes: PNG.byteLength },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    await raceTwoUploads(stack.files);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    const cleanup = await openPostgres(url, 'public');
    try {
      await cleanup.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await cleanup.close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('7 concurrency: only one of two parallel uploads succeeds (mysql)', async (t) => {
  const baseUrl = process.env.FILEVORA_MYSQL_URL;
  if (!baseUrl) {
    t.skip('FILEVORA_MYSQL_URL is not set');
    return;
  }
  const dbName = `filevora_quota_race_${Date.now()}_${process.pid}`;
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${dbName}`;
  const isolatedUrl = parsed.toString();
  const admin = await openMysql(baseUrl);
  try {
    await admin.exec(`CREATE DATABASE \`${dbName}\``);
  } finally {
    await admin.close();
  }

  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-quota-race-mysql-'));
  const stack = await startLocalStack(dir, {
    database: { url: isolatedUrl },
    defaults: { tenantQuotaBytes: PNG.byteLength },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    await raceTwoUploads(stack.files);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    const cleanup = await openMysql(baseUrl);
    try {
      await cleanup.exec(`DROP DATABASE IF EXISTS \`${dbName}\``);
    } finally {
      await cleanup.close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('9 enforcement ignores the usage cache', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-quota-nocache-'));
  const stack = await startLocalStack(dir, {
    defaults: { tenantQuotaBytes: PNG.byteLength },
    usage: { cacheTtlSeconds: 120 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    await uploadPng(stack.files, principal);
    const cached = await stack.files.getUsage({ principal });
    assert.equal(cached.cached, false);
    const hit = await stack.files.getUsage({ principal });
    assert.equal(hit.cached, true);
    // Stale-looking cache must not let a second upload through.
    await expectRejectsCode(
      stack.files.createUpload(
        {
          filename: 'blocked.png',
          mimeType: 'image/png',
          bytes: PNG.byteLength,
        },
        { principal },
      ),
      'QUOTA_EXCEEDED',
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
