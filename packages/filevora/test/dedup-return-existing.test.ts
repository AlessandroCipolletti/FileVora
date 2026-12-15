import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createS3Storage } from '../dist/storage/s3.js';
import type { Files } from '../dist/server/index.js';
import { PNG, uploadPng } from './trash-helpers.ts';
import { startLocalStack } from './local-stack.ts';

const tenant = 'tenant-a';
const ownerA = { id: 'user-a', tenantId: tenant };
const ownerB = { id: 'user-b', tenantId: tenant };

async function openService(dedup: {
  mode: 'return-existing' | 'share';
  scope?: 'owner' | 'tenant';
  discloseToUploader?: boolean;
}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-dedup-return-'));
  const stack = await startLocalStack(dir, {
    dedup: {
      mode: dedup.mode,
      scope: dedup.scope ?? 'owner',
      discloseToUploader: dedup.discloseToUploader ?? false,
    },
    processing: { mode: 'sync', spawn: 'never' },
  });
  const storage = createS3Storage(stack.files.config.storage.s3);
  return { dir, stack, storage, files: stack.files };
}

async function closeService(opened: {
  dir: string;
  stack: { files: Files; closeEmulator: () => Promise<void> };
  storage: import('../dist/types/index.js').StorageDriver;
}) {
  await opened.storage.close?.();
  await opened.stack.files.close();
  await opened.stack.closeEmulator();
  rmSync(opened.dir, { recursive: true, force: true });
}

test('return-existing gives the same file id for the same owner', async () => {
  const opened = await openService({ mode: 'return-existing' });
  try {
    const first = await uploadPng(opened.files, ownerA);
    const session = await opened.files.createUpload(
      {
        filename: 'again.png',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
        onDuplicate: 'return-existing',
      },
      { principal: ownerA },
    );
    await opened.files.writePart(session.id, 1, PNG, { principal: ownerA });
    const returned = await opened.files.completeUpload(
      session.id,
      {},
      {
        principal: ownerA,
      },
    );
    assert.equal(returned.id, first.id);
    assert.equal(returned.dedupOutcome, 'returned-existing');
    assert.equal(returned.duplicateOf, first.id);
  } finally {
    await closeService(opened);
  }
});

test('other owner with owner scope falls back to share', async () => {
  const opened = await openService({
    mode: 'return-existing',
    scope: 'owner',
    discloseToUploader: true,
  });
  try {
    const first = await uploadPng(opened.files, ownerA);
    const session = await opened.files.createUpload(
      {
        filename: 'b.png',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
        onDuplicate: 'return-existing',
      },
      { principal: ownerB },
    );
    await opened.files.writePart(session.id, 1, PNG, { principal: ownerB });
    const shared = await opened.files.completeUpload(
      session.id,
      {},
      {
        principal: ownerB,
        authorize: async ({ operation, fileId }) =>
          operation === 'file.read' && fileId === first.id,
      },
    );
    assert.notEqual(shared.id, first.id);
    assert.equal(shared.dedupOutcome, 'shared');
    assert.equal(shared.deduplicated, true);
  } finally {
    await closeService(opened);
  }
});

test('tenant scope with authorize returns the existing file', async () => {
  const opened = await openService({
    mode: 'return-existing',
    scope: 'tenant',
    discloseToUploader: true,
  });
  try {
    const first = await uploadPng(opened.files, ownerA);
    const session = await opened.files.createUpload(
      {
        filename: 'cross.png',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
        onDuplicate: 'return-existing',
      },
      {
        principal: ownerB,
        authorize: async ({ operation, fileId }) =>
          operation === 'file.read' && fileId === first.id,
      },
    );
    await opened.files.writePart(session.id, 1, PNG, { principal: ownerB });
    const returned = await opened.files.completeUpload(
      session.id,
      {},
      {
        principal: ownerB,
        authorize: async ({ operation, fileId }) =>
          operation === 'file.read' && fileId === first.id,
      },
    );
    assert.equal(returned.id, first.id);
    assert.equal(returned.dedupOutcome, 'returned-existing');
  } finally {
    await closeService(opened);
  }
});

test('tenant scope without read falls back to share and omits duplicateOf', async () => {
  const opened = await openService({
    mode: 'return-existing',
    scope: 'tenant',
    discloseToUploader: false,
  });
  try {
    await uploadPng(opened.files, ownerA);
    const session = await opened.files.createUpload(
      {
        filename: 'hidden.png',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
        onDuplicate: 'return-existing',
      },
      { principal: ownerB, authorize: async () => false },
    );
    await opened.files.writePart(session.id, 1, PNG, { principal: ownerB });
    const shared = await opened.files.completeUpload(
      session.id,
      {},
      {
        principal: ownerB,
        authorize: async () => false,
      },
    );
    assert.equal(shared.dedupOutcome, undefined);
    assert.equal(shared.duplicateOf, undefined);
    assert.equal(shared.deduplicated, undefined);
    assert.equal(shared.processingState, 'ready');
  } finally {
    await closeService(opened);
  }
});
