import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { runArchiveJobWithFiles } from '../dist/worker/archive-runner.js';
import { runWorker } from '../dist/worker/index.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './trash-helpers.ts';

const execFileAsync = promisify(execFile);
const principal = { id: 'user-prep', tenantId: 'tenant-prep' };
const ctx = { principal };

async function drain(
  files: Awaited<ReturnType<typeof startLocalStack>>['files'],
) {
  await runWorker({
    options: {
      ...workerConfigOptions(files.config),
      processing: { mode: 'worker', spawn: 'never', concurrency: 1 },
    },
    runArchiveJob: runArchiveJobWithFiles,
    maxIdleMs: 1500,
  });
}

async function unzipListing(zipPath: string): Promise<string> {
  const { stdout } = await execFileAsync('python3', [
    '-c',
    `import sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
print("\\n".join(z.namelist()))`,
    zipPath,
  ]);
  return stdout;
}

test('prepared archive job uploads ZIP and returns presigned URL', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-archive-prepare-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'worker', spawn: 'never' },
  });
  try {
    const a = await uploadPng(stack.files, principal, {
      filename: 'one.png',
    });
    const b = await uploadPng(stack.files, principal, { filename: 'two.png' });
    const grant = await stack.files.createArchive(
      {
        fileIds: [a.id, b.id],
        mode: 'prepared',
        filename: 'bundle.zip',
      },
      ctx,
    );
    assert.equal(grant.mode, 'prepared');
    assert.equal(grant.url, '');
    assert.ok(!grant.url.includes('/content/archive/'));

    const preparing = await stack.files.getArchive(grant.archiveId, ctx);
    assert.equal(preparing.status, 'preparing');

    await drain(stack.files);

    const ready = await stack.files.getArchive(grant.archiveId, ctx);
    assert.equal(ready.status, 'ready');
    assert.ok(ready.url);
    assert.ok(ready.url.startsWith('http'));

    const response = await fetch(ready.url!);
    assert.equal(response.ok, true);
    const bytes = Buffer.from(await response.arrayBuffer());
    const zipPath = path.join(dir, 'prepared.zip');
    writeFileSync(zipPath, bytes);
    const listing = await unzipListing(zipPath);
    assert.match(listing, /one\.png/);
    assert.match(listing, /two\.png/);
    assert.match(listing, /manifest\.json/);

    const sql = await (
      stack.files as unknown as {
        db: () => Promise<import('../dist/metadata/sqlite.js').Sql>;
      }
    ).db();
    const event = await sql.get<{ type: string }>(
      `SELECT type FROM filevora_events WHERE tenant_id = ? AND type = ? ORDER BY created_at DESC LIMIT 1`,
      [principal.tenantId, 'archive.prepared'],
    );
    assert.equal(event?.type, 'archive.prepared');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cancelArchive stops prepare and clears prepared object', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-archive-cancel-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const file = await uploadPng(stack.files, principal, { filename: 'x.png' });
    const grant = await stack.files.createArchive(
      { fileIds: [file.id], mode: 'prepared' },
      ctx,
    );
    const cancelled = await stack.files.cancelArchive(grant.archiveId, ctx);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.url, undefined);

    const sql = await (
      stack.files as unknown as {
        db: () => Promise<import('../dist/metadata/sqlite.js').Sql>;
      }
    ).db();
    const row = await sql.get<{ prepared_key: string | null }>(
      'SELECT prepared_key FROM filevora_archives WHERE id = ?',
      [grant.archiveId],
    );
    assert.equal(row?.prepared_key, null);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('retention sweep expires prepared archives and deletes temp objects', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-archive-expire-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    archive: { preparedTtlHours: 1 },
  });
  try {
    const file = await uploadPng(stack.files, principal, {
      filename: 'old.png',
    });
    const grant = await stack.files.createArchive(
      { fileIds: [file.id], mode: 'prepared' },
      ctx,
    );
    const sql = await (
      stack.files as unknown as {
        db: () => Promise<import('../dist/metadata/sqlite.js').Sql>;
      }
    ).db();
    await sql.run(
      `UPDATE filevora_archives SET expires_at = ?, status = 'ready', updated_at = ?
       WHERE id = ?`,
      ['2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', grant.archiveId],
    );
    const before = await sql.get<{ prepared_key: string | null }>(
      'SELECT prepared_key FROM filevora_archives WHERE id = ?',
      [grant.archiveId],
    );
    assert.ok(before?.prepared_key);
    const report = await stack.files.retentionSweep({ dryRun: false }, ctx);
    assert.ok((report as { archivesExpired?: number }).archivesExpired! >= 1);
    const after = await sql.get<{
      status: string;
      prepared_key: string | null;
    }>('SELECT status, prepared_key FROM filevora_archives WHERE id = ?', [
      grant.archiveId,
    ]);
    assert.equal(after?.status, 'expired');
    assert.equal(after?.prepared_key, null);
    const storage = await (
      stack.files as unknown as {
        driver: () => Promise<{ headObject: (k: string) => Promise<unknown> }>;
      }
    ).driver();
    assert.equal(await storage.headObject(before!.prepared_key!), null);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
