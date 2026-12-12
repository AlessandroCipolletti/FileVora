import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runWorker } from '../dist/worker/index.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack } from './local-stack.ts';
import { expectRejectsCode, uploadPng } from './trash-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const secret = 'trash-retention-hook';

async function listen(): Promise<{
  url: string;
  events: Array<{ event: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}> {
  const events: Array<{ event: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    events.push({
      event: String(request.headers['x-filevora-event']),
      body: JSON.parse(body) as Record<string, unknown>,
    });
    response.writeHead(204);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return {
    url: `http://127.0.0.1:${address.port}/hook`,
    events,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

test('automatic sweep purges expired trash with retention.enabled=false; report + webhook', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-sweep-'));
  const hook = await listen();
  const stack = await startLocalStack(dir, {
    retention: { enabled: false },
    trash: { retentionDays: 30 },
    processing: { mode: 'worker', spawn: 'never' },
    webhooks: { allowLoopback: true, url: hook.url, secret },
  });
  const options = workerConfigOptions(stack.files.config);
  try {
    const record = await uploadPng(stack.files, principal);
    await stack.files.trash(record.id, { principal });
    await runWorker({ once: true, maxIdleMs: 400, options });

    const db = new DatabaseSync(path.join(dir, 'meta.sqlite'));
    db.prepare('UPDATE filevora_assets SET purge_after = ? WHERE id = ?').run(
      new Date(Date.now() - 60_000).toISOString(),
      record.id,
    );
    db.close();

    const report = await stack.files.retentionSweep(
      { dryRun: false },
      { principal },
    );
    assert.equal(report.trashPurged, 1);
    assert.ok(report.filesDeleted >= 1);
    assert.ok(report.items.some((item) => item.reason === 'trash-expired'));

    await expectRejectsCode(
      stack.files.get(record.id, { principal }, { includeTrashed: true }),
      'FILE_NOT_FOUND',
    );

    for (let attempt = 0; attempt < 8; attempt += 1) {
      await runWorker({ once: true, maxIdleMs: 400, options });
      if (hook.events.some((event) => event.event === 'file.purged')) break;
    }
    const purged = hook.events.filter((event) => event.event === 'file.purged');
    assert.ok(purged.length >= 1, `events=${hook.events.map((e) => e.event)}`);
    assert.equal(purged[0]?.body.schemaVersion, 1);
    assert.equal(purged[0]?.body.fileId, record.id);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    await hook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('retention grace moves to trash as restorable retention; gracePeriodDays=0 purges immediately', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-grace-'));
  const stack = await startLocalStack(dir, {
    retention: { enabled: true, maxAgeDays: 1, gracePeriodDays: 7 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const record = await uploadPng(stack.files, principal);
    const db = new DatabaseSync(path.join(dir, 'meta.sqlite'));
    db.prepare('UPDATE filevora_assets SET created_at = ? WHERE id = ?').run(
      new Date(Date.now() - 3 * 86_400_000).toISOString(),
      record.id,
    );
    db.close();

    const trashed = await stack.files.retentionSweep(
      { dryRun: false },
      { principal },
    );
    assert.equal(trashed.filesTrashed, 1);
    assert.equal(trashed.filesDeleted, 0);
    const soft = await stack.files.get(
      record.id,
      { principal },
      { includeTrashed: true },
    );
    assert.equal(soft.trashReason, 'retention');
    assert.ok(soft.purgeAfter);

    const restored = await stack.files.restore(record.id, { principal });
    assert.equal(restored.trashedAt, null);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }

  const immediateDir = mkdtempSync(
    path.join(tmpdir(), 'filevora-trash-grace0-'),
  );
  const immediate = await startLocalStack(immediateDir, {
    retention: { enabled: true, maxAgeDays: 1, gracePeriodDays: 0 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const record = await uploadPng(immediate.files, principal);
    const db = new DatabaseSync(path.join(immediateDir, 'meta.sqlite'));
    db.prepare('UPDATE filevora_assets SET created_at = ? WHERE id = ?').run(
      new Date(Date.now() - 3 * 86_400_000).toISOString(),
      record.id,
    );
    db.close();
    const purged = await immediate.files.retentionSweep(
      { dryRun: false },
      { principal },
    );
    assert.equal(purged.filesDeleted, 1);
    assert.equal(purged.filesTrashed ?? 0, 0);
    await expectRejectsCode(
      immediate.files.get(record.id, { principal }, { includeTrashed: true }),
      'FILE_NOT_FOUND',
    );
  } finally {
    await immediate.files.close();
    await immediate.closeEmulator();
    rmSync(immediateDir, { recursive: true, force: true });
  }
});
