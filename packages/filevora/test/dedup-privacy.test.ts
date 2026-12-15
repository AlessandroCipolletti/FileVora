/**
 * Prompt § Tests (9) Privacy: cross-tenant isolation, MIME identity, public API.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createS3Storage } from '../dist/storage/s3.js';
import type { StorageDriver } from '../dist/types/index.js';
import { tenantPath } from '../dist/ids.js';
import type { Files } from '../dist/server/index.js';
import { PNG, uploadPng } from './trash-helpers.ts';
import { startLocalStack } from './local-stack.ts';

const tenantA = 'tenant-dedup-a';
const tenantB = 'tenant-dedup-b';
const userA = { id: 'user-a', tenantId: tenantA };
const userB = { id: 'user-b', tenantId: tenantB };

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

async function openService() {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-dedup-privacy-'));
  const stack = await startLocalStack(dir, {
    dedup: { mode: 'share' },
    processing: { mode: 'sync', spawn: 'never' },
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

test('identical bytes in two tenants do not share content or objects', async () => {
  const opened = await openService();
  try {
    const firstA = await uploadPng(opened.files, userA, { filename: 'a.png' });
    const firstB = await uploadPng(opened.files, userB, { filename: 'b.png' });
    assert.notEqual(firstA.id, firstB.id);
    const db = openMeta(opened.dir);
    const rows = db
      .prepare(
        `SELECT tenant_id, checksum FROM filevora_contents ORDER BY tenant_id`,
      )
      .all() as Array<{ tenant_id: string; checksum: string }>;
    db.close();
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.tenant_id, tenantA);
    assert.equal(rows[1]!.tenant_id, tenantB);
    assert.equal(rows[0]!.checksum, rows[1]!.checksum);
    const prefixA = `${tenantPath(tenantA)}/c/`;
    const prefixB = `${tenantPath(tenantB)}/c/`;
    assert.ok((await objectCount(opened.storage, prefixA)) >= 1);
    assert.ok((await objectCount(opened.storage, prefixB)) >= 1);
    const recordA = await opened.files.get(firstA.id, { principal: userA });
    const recordB = await opened.files.get(firstB.id, { principal: userB });
    assert.ok(!('contentId' in recordA));
    assert.ok(!('contentId' in recordB));
  } finally {
    await closeService(opened);
  }
});

test('same checksum and size with mismatched detected MIME does not dedup', async () => {
  const principal = { id: 'mime-user', tenantId: 'tenant-mime' };
  const opened = await openService();
  try {
    await uploadPng(opened.files, principal, { filename: 'first.png' });
    const db = openMeta(opened.dir);
    db.prepare(
      `UPDATE filevora_contents SET detected_mime = 'image/jpeg' WHERE tenant_id = ?`,
    ).run(principal.tenantId);
    db.close();
    const second = await uploadPng(opened.files, principal, {
      filename: 'second.png',
    });
    assert.equal(second.dedupOutcome, undefined);
    const db2 = openMeta(opened.dir);
    const fileRow = db2
      .prepare(
        'SELECT content_id AS content_id FROM filevora_assets WHERE id = ?',
      )
      .get(second.id) as { content_id: string | null };
    db2.close();
    assert.equal(fileRow.content_id, null);
    const checksum = createHash('sha256').update(PNG).digest('hex');
    const contents = openMeta(opened.dir)
      .prepare(
        `SELECT COUNT(*) AS n FROM filevora_contents WHERE tenant_id = ? AND checksum = ?`,
      )
      .get(principal.tenantId, checksum) as { n: number };
    assert.equal(Number(contents.n), 1);
  } finally {
    await closeService(opened);
  }
});
