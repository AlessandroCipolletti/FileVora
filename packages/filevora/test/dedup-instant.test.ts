import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Files } from '../dist/server/index.js';
import { isDeduplicatedCreateUpload } from '../dist/types/index.js';
import { PNG, expectRejectsCode, uploadPng } from './trash-helpers.ts';
import { startLocalStack } from './local-stack.ts';

const tenant = 'tenant-a';
const ownerA = { id: 'user-a', tenantId: tenant };
const ownerB = { id: 'user-b', tenantId: tenant };

function pngChecksum(): string {
  return createHash('sha256').update(PNG).digest('hex');
}

function openMeta(dir: string): DatabaseSync {
  return new DatabaseSync(path.join(dir, 'meta.sqlite'));
}

function sessionCount(db: DatabaseSync): number {
  return (
    db
      .prepare(
        'SELECT COUNT(*) AS n FROM filevora_assets WHERE session_id IS NOT NULL',
      )
      .get() as { n: number }
  ).n;
}

async function openService(dedup: {
  mode: 'share' | 'return-existing';
  instantUpload?: boolean;
  scope?: 'owner' | 'tenant';
}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-dedup-instant-'));
  const stack = await startLocalStack(dir, {
    dedup: {
      mode: dedup.mode,
      scope: dedup.scope ?? 'owner',
      instantUpload: dedup.instantUpload ?? true,
    },
    processing: { mode: 'sync', spawn: 'never' },
  });
  return { dir, stack, files: stack.files };
}

async function closeService(opened: {
  dir: string;
  stack: { files: Files; closeEmulator: () => Promise<void> };
}) {
  await opened.stack.files.close();
  await opened.stack.closeEmulator();
  rmSync(opened.dir, { recursive: true, force: true });
}

test('instant return-existing skips session for same owner', async () => {
  const opened = await openService({ mode: 'return-existing' });
  try {
    const first = await uploadPng(opened.files, ownerA);
    const dbBefore = openMeta(opened.dir);
    const before = sessionCount(dbBefore);
    dbBefore.close();
    const result = await opened.files.createUpload(
      {
        filename: 'again.png',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
        checksum: pngChecksum(),
        onDuplicate: 'return-existing',
      },
      { principal: ownerA },
    );
    assert.ok(isDeduplicatedCreateUpload(result));
    assert.equal(result.file.id, first.id);
    assert.equal(result.file.dedupOutcome, 'returned-existing');
    assert.equal(result.deduplicated, true);
    const dbAfter = openMeta(opened.dir);
    assert.equal(sessionCount(dbAfter), before);
    dbAfter.close();
  } finally {
    await closeService(opened);
  }
});

test('instant share creates a new file without a session', async () => {
  const opened = await openService({ mode: 'share' });
  try {
    const first = await uploadPng(opened.files, ownerA, { filename: 'a.png' });
    const dbBefore = openMeta(opened.dir);
    const before = sessionCount(dbBefore);
    dbBefore.close();
    const result = await opened.files.createUpload(
      {
        filename: 'b.png',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
        checksum: pngChecksum(),
        onDuplicate: 'share',
      },
      { principal: ownerA },
    );
    assert.ok(isDeduplicatedCreateUpload(result));
    assert.notEqual(result.file.id, first.id);
    assert.equal(result.file.deduplicated, true);
    assert.equal(result.file.dedupOutcome, 'shared');
    assert.equal(result.file.processingState, 'ready');
    const dbAfter = openMeta(opened.dir);
    assert.equal(sessionCount(dbAfter), before);
    dbAfter.close();
  } finally {
    await closeService(opened);
  }
});

test('other owner does not instant-return another file', async () => {
  const opened = await openService({
    mode: 'return-existing',
    scope: 'tenant',
  });
  try {
    const first = await uploadPng(opened.files, ownerA);
    const dbBefore = openMeta(opened.dir);
    const before = sessionCount(dbBefore);
    dbBefore.close();
    const result = await opened.files.createUpload(
      {
        filename: 'cross.png',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
        checksum: pngChecksum(),
        onDuplicate: 'return-existing',
      },
      { principal: ownerB },
    );
    assert.equal(isDeduplicatedCreateUpload(result), false);
    assert.notEqual(result.fileId, first.id);
    const dbAfter = openMeta(opened.dir);
    assert.equal(sessionCount(dbAfter), before + 1);
    dbAfter.close();
  } finally {
    await closeService(opened);
  }
});

test('trashed-only match does not instant dedup', async () => {
  const opened = await openService({ mode: 'return-existing' });
  try {
    const first = await uploadPng(opened.files, ownerA);
    await opened.files.trash(first.id, { principal: ownerA });
    const result = await opened.files.createUpload(
      {
        filename: 'after-trash.png',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
        checksum: pngChecksum(),
        onDuplicate: 'return-existing',
      },
      { principal: ownerA },
    );
    assert.equal(isDeduplicatedCreateUpload(result), false);
  } finally {
    await closeService(opened);
  }
});

test('instantUpload false creates a session despite matching hash', async () => {
  const opened = await openService({
    mode: 'share',
    instantUpload: false,
  });
  try {
    await uploadPng(opened.files, ownerA);
    const dbBefore = openMeta(opened.dir);
    const before = sessionCount(dbBefore);
    dbBefore.close();
    const result = await opened.files.createUpload(
      {
        filename: 'slow.png',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
        checksum: pngChecksum(),
        onDuplicate: 'share',
      },
      { principal: ownerA },
    );
    assert.equal(isDeduplicatedCreateUpload(result), false);
    const dbAfter = openMeta(opened.dir);
    assert.equal(sessionCount(dbAfter), before + 1);
    dbAfter.close();
  } finally {
    await closeService(opened);
  }
});

test('declared MIME must match stored detected MIME for instant dedup', async () => {
  const opened = await openService({ mode: 'return-existing' });
  try {
    await uploadPng(opened.files, ownerA);
    const dbBefore = openMeta(opened.dir);
    const before = sessionCount(dbBefore);
    dbBefore.close();
    const result = await opened.files.createUpload(
      {
        filename: 'wrong-mime.png',
        mimeType: 'image/jpeg',
        bytes: PNG.byteLength,
        checksum: pngChecksum(),
        onDuplicate: 'return-existing',
      },
      { principal: ownerA },
    );
    assert.equal(isDeduplicatedCreateUpload(result), false);
    const dbAfter = openMeta(opened.dir);
    assert.equal(sessionCount(dbAfter), before + 1);
    dbAfter.close();
  } finally {
    await closeService(opened);
  }
});

test('wrong declared size with known checksum rejects instant upload', async () => {
  const opened = await openService({ mode: 'share' });
  try {
    await uploadPng(opened.files, ownerA);
    await expectRejectsCode(
      opened.files.createUpload(
        {
          filename: 'bad-size.png',
          mimeType: 'image/png',
          bytes: PNG.byteLength + 1,
          checksum: pngChecksum(),
          onDuplicate: 'share',
        },
        { principal: ownerA },
      ),
      'CHECKSUM_MISMATCH',
    );
    const db = openMeta(opened.dir);
    assert.equal(sessionCount(db), 1);
    db.close();
  } finally {
    await closeService(opened);
  }
});
