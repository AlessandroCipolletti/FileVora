import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createS3Storage } from '../dist/storage/s3.js';
import type { StorageDriver } from '../dist/types/index.js';
import { tenantPath } from '../dist/ids.js';
import type { Files } from '../dist/server/index.js';
import { expectRejectsCode, PNG, uploadPng } from './trash-helpers.ts';
import { startLocalStack } from './local-stack.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };

function openMeta(dir: string): DatabaseSync {
  return new DatabaseSync(path.join(dir, 'meta.sqlite'));
}

async function objectCount(
  storage: StorageDriver,
  prefix: string,
): Promise<number> {
  const listed = await storage.list(prefix);
  let n = 0;
  for (const item of listed) {
    if (item.key.startsWith(prefix)) n += 1;
  }
  return n;
}

async function openService(
  dedup: { mode: 'off' | 'share' | 'return-existing' },
  processing: { mode: 'sync' | 'worker' } = { mode: 'sync' },
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-dedup-share-'));
  const stack = await startLocalStack(dir, {
    dedup,
    processing: { mode: processing.mode, spawn: 'never' },
  });
  const storage = createS3Storage(stack.files.config.storage.s3);
  return { dir, stack, storage, files: stack.files };
}

async function closeService(opened: {
  dir: string;
  stack: { files: Files; closeEmulator: () => Promise<void> };
  storage: StorageDriver;
}) {
  await opened.storage.close?.();
  await opened.stack.files.close();
  await opened.stack.closeEmulator();
  rmSync(opened.dir, { recursive: true, force: true });
}

test('dedup off stores a second original object and processes', async () => {
  const opened = await openService({ mode: 'off' });
  try {
    const first = await uploadPng(opened.files, principal);
    const second = await uploadPng(opened.files, principal);
    assert.notEqual(first.id, second.id);
    const db = openMeta(opened.dir);
    const contents = db
      .prepare('SELECT COUNT(*) AS n FROM filevora_contents')
      .get() as { n: number };
    db.close();
    assert.equal(contents.n, 0);
    const tenantPrefix = `${tenantPath(principal.tenantId)}/`;
    assert.ok((await objectCount(opened.storage, tenantPrefix)) >= 2);
    assert.equal(first.processingState, 'ready');
    assert.equal(second.processingState, 'ready');
  } finally {
    await closeService(opened);
  }
});

test('share reuses bytes, skips processing, and marks ready', async () => {
  const opened = await openService({ mode: 'share' });
  try {
    const first = await uploadPng(opened.files, principal, {
      filename: 'a.png',
    });
    assert.equal(first.dedupOutcome, undefined);
    const before = await objectCount(
      opened.storage,
      `${tenantPath(principal.tenantId)}/`,
    );
    const second = await uploadPng(opened.files, principal, {
      filename: 'b.png',
    });
    const after = await objectCount(
      opened.storage,
      `${tenantPath(principal.tenantId)}/`,
    );
    assert.equal(after, before);
    assert.notEqual(second.id, first.id);
    if (second.processingState !== 'ready') {
      const job = await opened.files.getJob(`preset_${second.id}`, {
        principal,
      });
      assert.fail(
        `processingState=${second.processingState} job=${job.state} err=${job.errorCode}`,
      );
    }
    assert.equal(second.processingState, 'ready');
    assert.equal(second.deduplicated, true);
    assert.equal(second.dedupOutcome, 'shared');
    const db = openMeta(opened.dir);
    const refs = db
      .prepare('SELECT ref_count FROM filevora_contents WHERE tenant_id = ?')
      .get(principal.tenantId) as { ref_count: number };
    db.close();
    assert.equal(Number(refs.ref_count), 2);
    const sql = opened.stack.files;
    const job = await sql.getJob(`preset_${second.id}`, { principal });
    assert.equal(job.state, 'succeeded');
  } finally {
    await closeService(opened);
  }
});

test('share with a different preset reuses versions and processes missing outputs', async () => {
  const opened = await openService({ mode: 'share' });
  try {
    const first = await uploadPng(opened.files, principal, {
      filename: 'thumb.png',
      preset: 'thumbnail',
    });
    assert.equal(first.processingState, 'ready');
    const before = await objectCount(
      opened.storage,
      `${tenantPath(principal.tenantId)}/`,
    );
    const second = await uploadPng(opened.files, principal, {
      filename: 'web.png',
      preset: 'web-optimized',
    });
    const after = await objectCount(
      opened.storage,
      `${tenantPath(principal.tenantId)}/`,
    );
    assert.ok(
      after > before,
      'expected new variant objects for missing outputs',
    );
    assert.equal(second.processingState, 'ready');
    assert.notEqual(second.id, first.id);
    const record = await opened.files.get(second.id, { principal });
    const names = new Set(record.variants.map((v) => v.name));
    assert.ok(names.has('thumbnail'));
    assert.ok(names.has('optimized'));
    assert.ok(names.has('hd'));
  } finally {
    await closeService(opened);
  }
});

test('different bytes create separate content rows in share mode', async () => {
  const opened = await openService({ mode: 'share' });
  try {
    await uploadPng(opened.files, principal, { filename: 'a.png' });
    const other = Buffer.from(PNG);
    const tail = other.length - 1;
    other[tail] = other[tail]! ^ 0xff;
    const session = await opened.files.createUpload(
      {
        filename: 'b.png',
        mimeType: 'image/png',
        bytes: other.byteLength,
      },
      { principal },
    );
    await opened.files.writePart(session.id, 1, other, { principal });
    await opened.files.completeUpload(session.id, {}, { principal });
    const db = openMeta(opened.dir);
    const contents = db
      .prepare('SELECT COUNT(*) AS n FROM filevora_contents')
      .get() as { n: number };
    db.close();
    assert.equal(contents.n, 2);
  } finally {
    await closeService(opened);
  }
});

test('upload policy dedupForbid rejects share', async () => {
  const opened = await openService({ mode: 'share' });
  try {
    await uploadPng(opened.files, principal);
    const ctx = {
      principal,
      policy: { dedupForbid: ['share' as const] },
    };
    await expectRejectsCode(
      (async () => {
        const created = await opened.files.createUpload(
          {
            filename: 'dup.png',
            mimeType: 'image/png',
            bytes: PNG.byteLength,
          },
          ctx,
        );
        await opened.files.writePart(created.id, 1, PNG, ctx);
        return opened.files.completeUpload(created.id, {}, ctx);
      })(),
      'DEDUP_NOT_ALLOWED',
    );
  } finally {
    await closeService(opened);
  }
});
