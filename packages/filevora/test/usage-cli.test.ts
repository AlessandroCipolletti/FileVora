import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../dist/cli/main.js';
import { openSqlite } from '../dist/metadata/sqlite.js';
import { startLocalStack } from './local-stack.ts';
import { assertUsageReportShape, PNG, uploadPng } from './usage-helpers.ts';

const principalA = { id: 'user-a', tenantId: 'tenant-cli-a' };
const principalB = { id: 'user-b', tenantId: 'tenant-cli-b' };

test('12 CLI usage --json validates; --all pages without loading all', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-usage-cli-'));
  const dbPath = path.join(dir, 'meta.sqlite');
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    await uploadPng(stack.files, principalA, { filename: 'a.png' });
    await uploadPng(stack.files, principalB, { filename: 'b.png' });
    // Release the SQLite lock so the CLI process can open the same file.
    await stack.files.close();

    const raw = openSqlite(dbPath);
    try {
      const now = new Date().toISOString();
      for (let index = 0; index < 51; index += 1) {
        await raw.run(
          `INSERT INTO filevora_assets (
            id, tenant_id, owner_id, original_name, declared_mime, detected_mime, bytes, checksum,
            original_object_key, visibility, upload_state, processing_state, preset, metadata_json,
            pinned, created_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, NULL, ?, 0, ?, ?, NULL)`,
          [
            `file_page_${index}`,
            `tenant-page-${String(index).padStart(2, '0')}`,
            'user',
            'n.txt',
            'text/plain',
            'text/plain',
            1,
            'private',
            'verified',
            'ready',
            '{}',
            now,
            now,
          ],
        );
      }
    } finally {
      await raw.close();
    }

    const env = {
      FILEVORA_ENV: 'test',
      FILEVORA_DATABASE_URL: `sqlite://${dbPath}`,
      REDIS_URL: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
      FILEVORA_S3_ENDPOINT: stack.emulatorUrl,
      FILEVORA_S3_BUCKET: 'filevora-test',
      FILEVORA_S3_REGION: 'us-east-1',
      FILEVORA_S3_ACCESS_KEY_ID: 'test',
      FILEVORA_S3_SECRET_ACCESS_KEY: 'test-secret-value',
      FILEVORA_S3_FORCE_PATH_STYLE: 'true',
      FILEVORA_SIGNING_SECRET: 'test-signing-secret-value',
    };

    const oneLines: string[] = [];
    const one = await runCli(
      ['usage', '--tenant', principalA.tenantId, '--json'],
      env,
      { stdout: (line) => oneLines.push(line), stderr: () => undefined },
    );
    assert.equal(one, 0);
    const report = JSON.parse(oneLines.join('')) as unknown;
    assertUsageReportShape(report);
    assert.equal(
      (report as { tenantId: string }).tenantId,
      principalA.tenantId,
    );
    assert.equal(
      (report as { quota: { usedBytes: number } }).quota.usedBytes,
      PNG.byteLength,
    );

    const allLines: string[] = [];
    const all = await runCli(['usage', '--all', '--json'], env, {
      stdout: (line) => allLines.push(line),
      stderr: () => undefined,
    });
    assert.equal(all, 0);
    const reports = allLines
      .join('')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { tenantId: string });
    assert.ok(reports.length > 50);
    for (const item of reports) assertUsageReportShape(item);
    const tenants = new Set(reports.map((r) => r.tenantId));
    assert.ok(tenants.has(principalA.tenantId));
    assert.ok(tenants.has(principalB.tenantId));
  } finally {
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
