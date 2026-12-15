import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileSdkError } from '../dist/errors/error.js';
import type { BulkInput, BulkJobRef, BulkResult } from '../dist/types/index.js';
import type { Files } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
import { expectRejectsCode, uploadPng } from './trash-helpers.ts';

function isBulkResult(out: BulkResult | BulkJobRef): out is BulkResult {
  return 'items' in out;
}

async function bulkSync(
  files: Files,
  input: BulkInput,
  requestCtx: { principal: typeof principal },
): Promise<BulkResult> {
  const out = await files.bulk(input, requestCtx);
  if (!isBulkResult(out)) {
    throw new Error('expected synchronous bulk result');
  }
  return out;
}

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const otherTenant = { id: 'user-b', tenantId: 'tenant-b' };

test('bulk sync trash, restore, tags, favorite — per-item results and changed flag', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-sync-ops-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const a = await uploadPng(stack.files, principal, { filename: 'a.png' });
    const b = await uploadPng(stack.files, principal, { filename: 'b.png' });

    const trashed = await bulkSync(
      stack.files,
      { operation: 'trash', fileIds: [a.id, b.id] },
      { principal },
    );
    assert.equal(trashed.mode, 'sync');
    assert.equal(trashed.succeeded, 2);
    assert.equal(
      trashed.items.every((row) => row.ok && row.changed !== false),
      true,
    );

    const eventsAfterTrash = (
      await stack.files.listEvents({ principal }, { fileId: a.id })
    ).events.filter((event) => event.type === 'file.trashed');
    assert.equal(eventsAfterTrash.length, 1);

    const noopTrash = await bulkSync(
      stack.files,
      { operation: 'trash', fileIds: [a.id] },
      { principal },
    );
    assert.equal(noopTrash.items[0]?.ok, true);
    assert.equal(noopTrash.items[0]?.changed, false);
    const eventsAfterNoop = (
      await stack.files.listEvents({ principal }, { fileId: a.id })
    ).events.filter((event) => event.type === 'file.trashed');
    assert.equal(eventsAfterNoop.length, 1);

    const restored = await bulkSync(
      stack.files,
      { operation: 'restore', fileIds: [a.id, b.id] },
      { principal },
    );
    assert.equal(restored.succeeded, 2);

    const tagged = await bulkSync(
      stack.files,
      {
        operation: 'tags',
        fileIds: [a.id],
        params: { add: [{ tag: 'bulk', category: 'custom' }] },
      },
      { principal },
    );
    assert.equal(tagged.items[0]?.ok, true);
    assert.equal(tagged.items[0]?.changed, true);

    const fav = await bulkSync(
      stack.files,
      {
        operation: 'favorite',
        fileIds: [a.id],
        params: { favorite: true },
      },
      { principal },
    );
    assert.equal(fav.items[0]?.ok, true);
    assert.equal(fav.items[0]?.changed, true);

    const db = new DatabaseSync(path.join(dir, 'meta.sqlite'));
    const row = db
      .prepare('SELECT state, report_json FROM filevora_bulk_runs WHERE id = ?')
      .get(fav.bulkId) as { state: string; report_json: string };
    assert.equal(row.state, 'succeeded');
    assert.ok(row.report_json.includes('"succeeded":1'));
    db.close();
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bulk sync attrs, visibility, libraryHidden, purge with confirm', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-metadata-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const record = await uploadPng(stack.files, principal, {
      filename: 'meta.png',
    });
    await stack.files.patchAttrs(
      record.id,
      { source: 'upload' },
      { principal },
    );

    const attrs = await bulkSync(
      stack.files,
      {
        operation: 'attrs',
        fileIds: [record.id],
        params: { set: { campaign: 'winter' }, unset: [] },
      },
      { principal },
    );
    assert.equal(attrs.items[0]?.changed, true);
    const afterAttrs = await stack.files.get(record.id, { principal });
    assert.equal(afterAttrs.attrs.campaign, 'winter');
    assert.equal(afterAttrs.attrs.source, 'upload');

    const noopAttrs = await bulkSync(
      stack.files,
      {
        operation: 'attrs',
        fileIds: [record.id],
        params: { set: { campaign: 'winter' } },
      },
      { principal },
    );
    assert.equal(noopAttrs.items[0]?.changed, false);

    const hidden = await bulkSync(
      stack.files,
      {
        operation: 'libraryHidden',
        fileIds: [record.id],
        params: { hidden: true },
      },
      { principal },
    );
    assert.equal(hidden.items[0]?.changed, true);

    const vis = await bulkSync(
      stack.files,
      {
        operation: 'visibility',
        fileIds: [record.id],
        params: { visibility: 'private' },
      },
      { principal },
    );
    assert.equal(vis.items[0]?.changed, false);

    await bulkSync(
      stack.files,
      { operation: 'trash', fileIds: [record.id] },
      { principal },
    );
    const purged = await bulkSync(
      stack.files,
      {
        operation: 'purge',
        fileIds: [record.id],
        confirm: 'permanently-delete',
      },
      { principal },
    );
    assert.equal(purged.items[0]?.ok, true);
    assert.equal(purged.items[0]?.changed, true);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bulk filter selection enforces expectedCount and allowAll', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-filter-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const a = await uploadPng(stack.files, principal, { filename: 'a.png' });
    const b = await uploadPng(stack.files, principal, { filename: 'b.png' });
    await stack.files.setFavorite(a.id, true, { principal });

    await expectRejectsCode(
      stack.files.bulk(
        {
          operation: 'tags',
          filter: { type: 'image' },
          params: { add: [{ tag: 'x', category: 'custom' }] },
        },
        { principal },
      ),
      'INVALID_CONFIG',
    );

    await expectRejectsCode(
      stack.files.bulk(
        {
          operation: 'tags',
          filter: { type: 'image' },
          expectedCount: 99,
          params: { add: [{ tag: 'x', category: 'custom' }] },
        },
        { principal },
      ),
      'BULK_SELECTION_CHANGED',
    );

    const before = await stack.files.get(a.id, { principal });
    assert.equal(
      before.tags.some((tag) => tag.tag === 'x'),
      false,
    );

    const tagged = await bulkSync(
      stack.files,
      {
        operation: 'tags',
        filter: { type: 'image' },
        expectedCount: 2,
        params: { add: [{ tag: 'draft', category: 'custom' }] },
      },
      { principal },
    );
    assert.equal(tagged.total, 2);
    const ids = tagged.items.map((item) => item.fileId).sort();
    assert.deepEqual(ids, [a.id, b.id].sort());

    const favoritedOnly = await bulkSync(
      stack.files,
      {
        operation: 'tags',
        filter: { favorited: true },
        expectedCount: 1,
        params: { add: [{ tag: 'star', category: 'custom' }] },
      },
      { principal },
    );
    assert.equal(favoritedOnly.total, 1);
    assert.equal(favoritedOnly.items[0]?.fileId, a.id);

    await expectRejectsCode(
      stack.files.bulk(
        {
          operation: 'tags',
          filter: {},
          expectedCount: 2,
          params: { add: [{ tag: 'nope', category: 'custom' }] },
        },
        { principal },
      ),
      'INVALID_CONFIG',
    );

    const broad = await bulkSync(
      stack.files,
      {
        operation: 'tags',
        filter: {},
        allowAll: true,
        expectedCount: 2,
        params: { add: [{ tag: 'all', category: 'custom' }] },
      },
      { principal },
    );
    assert.equal(broad.succeeded, 2);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bulk fileIds refuse BULK_TOO_LARGE', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-too-large-'));
  const stack = await startLocalStack(dir, {
    bulk: { maxItems: 2, maxSyncItems: 10 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const ids = await Promise.all([
      uploadPng(stack.files, principal, { filename: '1.png' }),
      uploadPng(stack.files, principal, { filename: '2.png' }),
      uploadPng(stack.files, principal, { filename: '3.png' }),
    ]);
    await expectRejectsCode(
      stack.files.bulk(
        { operation: 'trash', fileIds: ids.map((row) => row.id) },
        { principal },
      ),
      'BULK_TOO_LARGE',
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('atomic bulk refused for trash', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-atomic-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const a = await uploadPng(stack.files, principal);
    await expectRejectsCode(
      stack.files.bulk(
        { operation: 'trash', fileIds: [a.id], atomic: true },
        { principal },
      ),
      'BULK_ATOMIC_REFUSED',
    );
    const live = await stack.files.get(a.id, { principal });
    assert.equal(live.trashedAt, null);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bulk tenant isolation and trashMany regression', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-tenant-'));
  const stack = await startLocalStack(dir, {
    defaults: { maxFilesPerBatch: 10 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const foreign = await uploadPng(stack.files, otherTenant);
    const mine = await uploadPng(stack.files, principal);

    const bulk = await bulkSync(
      stack.files,
      { operation: 'trash', fileIds: [mine.id, foreign.id] },
      { principal },
    );
    assert.deepEqual(
      bulk.items.map((row) => ({
        fileId: row.fileId,
        ok: row.ok,
        errorCode: row.errorCode,
      })),
      [
        { fileId: mine.id, ok: true, errorCode: undefined },
        { fileId: foreign.id, ok: false, errorCode: 'FILE_NOT_FOUND' },
      ],
    );

    await stack.files.restore(mine.id, { principal });

    const batch = await stack.files.trashMany([mine.id, 'missing-id'], {
      principal,
    });
    assert.deepEqual(
      batch.map((row) => ({
        fileId: row.fileId,
        ok: row.ok,
        errorCode: row.errorCode,
      })),
      [
        { fileId: mine.id, ok: true, errorCode: undefined },
        { fileId: 'missing-id', ok: false, errorCode: 'FILE_NOT_FOUND' },
      ],
    );

    await stack.files.trash(mine.id, { principal });

    const restored = await stack.files.restoreMany([mine.id, 'missing-id'], {
      principal,
    });
    assert.deepEqual(
      restored.map((row) => ({
        fileId: row.fileId,
        ok: row.ok,
        errorCode: row.errorCode,
      })),
      [
        { fileId: mine.id, ok: true, errorCode: undefined },
        { fileId: 'missing-id', ok: false, errorCode: 'FILE_NOT_FOUND' },
      ],
    );

    await assert.rejects(
      stack.files.trashMany(
        ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'],
        {
          principal,
        },
      ),
      (error: unknown) =>
        error instanceof FileSdkError && error.code === 'INVALID_CONFIG',
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bulk purge requires confirm', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-purge-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const record = await uploadPng(stack.files, principal);
    await stack.files.trash(record.id, { principal });
    await expectRejectsCode(
      stack.files.bulk(
        { operation: 'purge', fileIds: [record.id] },
        { principal },
      ),
      'INVALID_CONFIG',
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('atomic bulk tags roll back when one item fails', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-atomic-tags-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const a = await uploadPng(stack.files, principal, { filename: 'a.png' });
    await expectRejectsCode(
      stack.files.bulk(
        {
          operation: 'tags',
          fileIds: [a.id, 'fil_missing'],
          atomic: true,
          params: { add: [{ tag: 'rolled', category: 'custom' }] },
        },
        { principal },
      ),
      'INVALID_CONFIG',
    );
    const live = await stack.files.get(a.id, { principal });
    assert.equal(
      live.tags.some((row) => row.tag === 'rolled'),
      false,
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
