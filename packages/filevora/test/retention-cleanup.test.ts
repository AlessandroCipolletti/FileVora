import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../dist/cli/main.js';
import type { Files } from '../dist/server/index.js';
import { startLocalStack, TEST_REDIS_URL } from './local-stack.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function upload(files: Files, name: string) {
  const session = await files.createUploadSession(
    { filename: name, mimeType: 'image/png', bytes: PNG.byteLength },
    { principal },
  );
  await files.writePart(session.id, 1, PNG, { principal });
  return files.completeUpload(session.id, {}, { principal });
}

test('stored mode records last access and deletes only past the lifetime', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-retain-stored-'));
  const stack = await startLocalStack(dir, {
    upload: { chunkBytes: 64 * 1024 },
    processing: { mode: 'sync', spawn: 'never' },
    retention: {
      enabled: true,
      unusedAfterDays: 1,
      gracePeriodDays: 0,
      cleanupIntervalMinutes: 1,
    },
  });
  const files = stack.files;
  try {
    const old = await upload(files, 'old.png');
    const fresh = await upload(files, 'fresh.png');
    const db = new DatabaseSync(path.join(dir, 'meta.sqlite'));
    db.prepare('UPDATE filevora_assets SET created_at = ? WHERE id = ?').run(
      new Date(Date.now() - 3 * 86_400_000).toISOString(),
      old.id,
    );
    const preview = await files.retentionSweep({ dryRun: true }, { principal });
    assert.equal(preview.filesEligible, 1);
    assert.equal(preview.items[0]?.reason, 'unused');
    assert.equal(preview.filesDeleted, 0);
    await files.getDeliveryUrls(
      old.id,
      { baseUrl: 'http://files.test' },
      { principal },
    );
    const kept = await files.retentionSweep({ dryRun: true }, { principal });
    assert.equal(kept.filesEligible, 0);
    db.prepare(
      'UPDATE filevora_assets SET last_accessed_at = ?, created_at = ? WHERE id = ?',
    ).run(
      new Date(Date.now() - 3 * 86_400_000).toISOString(),
      new Date(Date.now() - 3 * 86_400_000).toISOString(),
      old.id,
    );
    const removed = await files.retentionSweep(
      { dryRun: false },
      { principal },
    );
    assert.equal(removed.filesDeleted, 1);
    await assert.rejects(files.get(old.id, { principal }));
    assert.equal((await files.get(fresh.id, { principal })).id, fresh.id);
    db.close();
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('retention config without a database URL is rejected', () => {
  const lines: string[] = [];
  return runCli(
    ['cleanup', '--dry-run', '--json', '--tenant', 'tenant-a'],
    {
      FILEVORA_ENV: 'test',
      FILEVORA_RETENTION_ENABLED: 'true',
      FILEVORA_RETENTION_MAX_AGE_DAYS: '30',
      REDIS_URL: TEST_REDIS_URL,
    },
    { stdout: (line) => lines.push(line), stderr: () => undefined },
  ).then((code) => {
    assert.equal(code, 1);
    assert.match(lines.join(''), /INVALID_CONFIG|FILEVORA_DATABASE_URL/);
  });
});

test('cleanup CLI dry-run prints a report', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-retain-cli-'));
  const stack = await startLocalStack(dir, {
    retention: {
      enabled: true,
      maxAgeDays: 30,
      gracePeriodDays: 0,
    },
  });
  try {
    const lines: string[] = [];
    const code = await runCli(
      ['cleanup', '--dry-run', '--json', '--tenant', 'tenant-a'],
      {
        FILEVORA_ENV: 'test',
        FILEVORA_DATABASE_URL: `sqlite://${path.join(dir, 'meta.sqlite')}`,
        FILEVORA_S3_BUCKET: 'filevora-test',
        FILEVORA_S3_ENDPOINT: stack.emulatorUrl,
        FILEVORA_S3_ACCESS_KEY_ID: 'test',
        FILEVORA_S3_SECRET_ACCESS_KEY: 'test-secret-value',
        FILEVORA_S3_FORCE_PATH_STYLE: 'true',
        FILEVORA_RETENTION_ENABLED: 'true',
        FILEVORA_RETENTION_MAX_AGE_DAYS: '30',
        REDIS_URL: TEST_REDIS_URL,
      },
      { stdout: (line) => lines.push(line), stderr: () => undefined },
    );
    assert.equal(code, 0);
    const report = JSON.parse(lines.join('')) as { dryRun: boolean };
    assert.equal(report.dryRun, true);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
