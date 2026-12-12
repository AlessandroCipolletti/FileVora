import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileSdkError } from '../dist/errors/error.js';
import { createFilesHandler } from '../dist/http/index.js';
import { startLocalStack } from './local-stack.ts';
import { createMockGemini, openSearchFiles } from './search-helpers.ts';
import { expectRejectsCode, PNG, uploadPng } from './trash-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const other = { id: 'user-b', tenantId: 'tenant-a' };

test('DELETE stays permanent when trash.enabled is false (1.0 compat)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-compat-'));
  const stack = await startLocalStack(dir, {
    trash: { enabled: false, retentionDays: 30 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const record = await uploadPng(stack.files, principal);
    await stack.files.delete(record.id, { principal });
    await expectRejectsCode(
      stack.files.get(record.id, { principal }, { includeTrashed: true }),
      'FILE_NOT_FOUND',
    );
    const db = new DatabaseSync(path.join(dir, 'meta.sqlite'));
    const row = db
      .prepare(
        'SELECT deleted_at, trashed_at, processing_state FROM filevora_assets WHERE id = ?',
      )
      .get(record.id) as {
      deleted_at: string | null;
      trashed_at: string | null;
      processing_state: string;
    };
    assert.ok(row.deleted_at);
    assert.equal(row.trashed_at, null);
    assert.equal(row.processing_state, 'deleted');
    db.close();
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('trash.enabled=true: DELETE trashes; permanent=true purges', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-enabled-'));
  const stack = await startLocalStack(dir, {
    trash: { enabled: true, retentionDays: 14 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  const handler = createFilesHandler({
    files: stack.files,
    authenticate: async () => principal,
    authorize: async () => true,
    policy: async () => ({}),
  });
  try {
    const soft = await uploadPng(stack.files, principal, {
      filename: 'soft.png',
    });
    await stack.files.delete(soft.id, { principal });
    const trashed = await stack.files.get(
      soft.id,
      { principal },
      { includeTrashed: true },
    );
    assert.ok(trashed.trashedAt);
    assert.equal(trashed.trashReason, 'user');
    assert.ok(trashed.purgeAfter);

    const hard = await uploadPng(stack.files, principal, {
      filename: 'hard.png',
    });
    const deleted = await handler(
      new Request(`http://app.local/files/${hard.id}?permanent=true`, {
        method: 'DELETE',
      }),
    );
    assert.equal(deleted.status, 200);
    await expectRejectsCode(
      stack.files.get(hard.id, { principal }, { includeTrashed: true }),
      'FILE_NOT_FOUND',
    );

    await stack.files.delete(soft.id, { principal }, { permanent: true });
    await expectRejectsCode(
      stack.files.get(soft.id, { principal }, { includeTrashed: true }),
      'FILE_NOT_FOUND',
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('trash then restore preserves bytes, versions, attrs, tags, favorites, hidden, visibility, description', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-restore-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    defaults: { allowPublicFiles: true },
    descriptions: { enabled: false },
  });
  try {
    const record = await uploadPng(stack.files, principal, {
      preset: 'thumbnail',
    });
    await stack.files.patchAttrs(record.id, { album: 'summer' }, { principal });
    await stack.files.addTags(
      record.id,
      [{ tag: 'beach', category: 'subject' }],
      { principal },
    );
    await stack.files.setFavorite(record.id, true, { principal });
    await stack.files.setLibraryHidden(record.id, true, { principal });
    await stack.files.setVisibility(record.id, 'public', { principal });
    const db = new DatabaseSync(path.join(dir, 'meta.sqlite'));
    db.prepare(
      `UPDATE filevora_assets
       SET description_long = ?, description_short = ?, description_status = 'done',
           described_at = ?, description_model = 'test'
       WHERE id = ?`,
    ).run(
      'A tiny PNG beach scene.',
      'Tiny beach PNG',
      new Date().toISOString(),
      record.id,
    );
    db.close();

    const before = await stack.files.get(record.id, { principal });
    assert.ok(before.variants.some((v) => v.name === 'thumbnail'));
    assert.equal(before.attrs.album, 'summer');
    assert.equal(before.favorited, true);
    assert.equal(before.libraryHidden, true);
    assert.equal(before.visibility, 'public');
    assert.equal(before.description?.short, 'Tiny beach PNG');

    const originalKey = (
      new DatabaseSync(path.join(dir, 'meta.sqlite'))
        .prepare('SELECT original_object_key FROM filevora_assets WHERE id = ?')
        .get(record.id) as { original_object_key: string }
    ).original_object_key;

    await stack.files.trash(record.id, { principal });
    const restored = await stack.files.restore(record.id, { principal });
    assert.equal(restored.trashedAt, null);
    assert.equal(restored.purgeAfter, null);
    assert.equal(restored.trashReason, null);
    assert.equal(restored.attrs.album, 'summer');
    assert.equal(restored.favorited, true);
    assert.equal(restored.libraryHidden, true);
    assert.equal(restored.visibility, 'public');
    assert.equal(restored.description?.long, 'A tiny PNG beach scene.');
    assert.equal(restored.description?.short, 'Tiny beach PNG');
    assert.deepEqual(
      restored.tags.map((t) => ({ tag: t.tag, category: t.category })),
      [{ tag: 'beach', category: 'subject' }],
    );
    assert.ok(restored.variants.some((v) => v.name === 'thumbnail'));
    assert.equal(restored.bytes, before.bytes);
    assert.equal(restored.processingState, before.processingState);

    const afterKey = (
      new DatabaseSync(path.join(dir, 'meta.sqlite'))
        .prepare('SELECT original_object_key FROM filevora_assets WHERE id = ?')
        .get(record.id) as { original_object_key: string }
    ).original_object_key;
    assert.equal(afterKey, originalKey);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('trashed files are excluded from get, getMany, list modes, progress, and mutations', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-invisible-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const live = await uploadPng(stack.files, principal, {
      filename: 'live.png',
    });
    const gone = await uploadPng(stack.files, principal, {
      filename: 'gone.png',
    });
    await stack.files.trash(gone.id, { principal });

    await expectRejectsCode(
      stack.files.get(gone.id, { principal }),
      'FILE_NOT_FOUND',
    );
    const many = await stack.files.getMany([live.id, gone.id], { principal });
    assert.deepEqual(
      many.map((item) => item.id),
      [live.id],
    );
    const manyWith = await stack.files.getMany(
      [gone.id],
      { principal },
      {
        includeTrashed: true,
      },
    );
    assert.equal(manyWith[0]?.id, gone.id);

    const excludedDefault = await stack.files.list({}, { principal });
    assert.ok(excludedDefault.items.some((item) => item.id === live.id));
    assert.equal(
      excludedDefault.items.some((item) => item.id === gone.id),
      false,
    );
    const excludedExplicit = await stack.files.list(
      { trashed: 'exclude' },
      { principal },
    );
    assert.ok(excludedExplicit.items.some((item) => item.id === live.id));
    assert.equal(
      excludedExplicit.items.some((item) => item.id === gone.id),
      false,
    );
    const included = await stack.files.list(
      { trashed: 'include' },
      { principal },
    );
    assert.ok(included.items.some((item) => item.id === live.id));
    assert.ok(included.items.some((item) => item.id === gone.id));
    const only = await stack.files.list({ trashed: 'only' }, { principal });
    assert.deepEqual(
      only.items.map((item) => item.id),
      [gone.id],
    );
    assert.ok(only.items[0]?.purgeAfter);

    await expectRejectsCode(
      stack.files.processingSnapshot(gone.id, { principal }),
      'FILE_NOT_FOUND',
    );
    await expectRejectsCode(
      stack.files.patchAttrs(gone.id, { k: 'v' }, { principal }),
      'FILE_NOT_FOUND',
    );
    await expectRejectsCode(
      stack.files.addTags(gone.id, [{ tag: 'x' }], { principal }),
      'FILE_NOT_FOUND',
    );
    await expectRejectsCode(
      stack.files.setFavorite(gone.id, true, { principal }),
      'FILE_NOT_FOUND',
    );
    await expectRejectsCode(
      stack.files.setLibraryHidden(gone.id, true, { principal }),
      'FILE_NOT_FOUND',
    );
    await expectRejectsCode(
      stack.files.setVisibility(gone.id, 'private', { principal }),
      'FILE_NOT_FOUND',
    );
    await expectRejectsCode(
      stack.files.process(gone.id, {}, { principal }),
      'FILE_NOT_FOUND',
    );
    await expectRejectsCode(
      stack.files.transform(gone.id, { operations: [] }, { principal }),
      'FILE_NOT_FOUND',
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restore after purge_after is TRASH_EXPIRED; purged is FILE_NOT_FOUND; trash/restore no-ops', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-rules-'));
  const stack = await startLocalStack(dir, {
    trash: { retentionDays: 30 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const record = await uploadPng(stack.files, principal);
    const first = await stack.files.trash(record.id, { principal });
    const purgeAfter = first.purgeAfter;
    assert.ok(purgeAfter);
    const second = await stack.files.trash(record.id, { principal });
    assert.equal(second.purgeAfter, purgeAfter);
    assert.equal(second.trashedAt, first.trashedAt);

    const live = await uploadPng(stack.files, principal, {
      filename: 'alive.png',
    });
    const noop = await stack.files.restore(live.id, { principal });
    assert.equal(noop.id, live.id);
    assert.equal(noop.trashedAt, null);

    const db = new DatabaseSync(path.join(dir, 'meta.sqlite'));
    db.prepare('UPDATE filevora_assets SET purge_after = ? WHERE id = ?').run(
      new Date(Date.now() - 60_000).toISOString(),
      record.id,
    );
    db.close();

    const expired = await expectRejectsCode(
      stack.files.restore(record.id, { principal }),
      'TRASH_EXPIRED',
    );
    assert.equal(expired.httpStatus, 410);

    await stack.files.purge(record.id, { principal });
    await expectRejectsCode(
      stack.files.restore(record.id, { principal }),
      'FILE_NOT_FOUND',
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('batch trash/restore return per-id results and enforce the batch limit', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-batch-'));
  const stack = await startLocalStack(dir, {
    defaults: { maxFilesPerBatch: 10 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const a = await uploadPng(stack.files, principal, { filename: 'a.png' });
    const b = await uploadPng(stack.files, principal, { filename: 'b.png' });
    const results = await stack.files.trashMany([a.id, 'missing-id', b.id], {
      principal,
    });
    assert.deepEqual(
      results.map((row) => ({
        fileId: row.fileId,
        ok: row.ok,
        errorCode: row.errorCode,
      })),
      [
        { fileId: a.id, ok: true, errorCode: undefined },
        { fileId: 'missing-id', ok: false, errorCode: 'FILE_NOT_FOUND' },
        { fileId: b.id, ok: true, errorCode: undefined },
      ],
    );

    const restored = await stack.files.restoreMany([a.id, b.id], {
      principal,
    });
    assert.equal(
      restored.every((row) => row.ok),
      true,
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }

  const limitedDir = mkdtempSync(
    path.join(tmpdir(), 'filevora-trash-batch-limit-'),
  );
  const limited = await startLocalStack(limitedDir, {
    defaults: { maxFilesPerBatch: 2 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    await assert.rejects(
      limited.files.trashMany(['a', 'b', 'c'], { principal }),
      (error: unknown) =>
        error instanceof FileSdkError && error.code === 'INVALID_CONFIG',
    );
  } finally {
    await limited.files.close();
    await limited.closeEmulator();
    rmSync(limitedDir, { recursive: true, force: true });
  }
});

test('quota counts trashed bytes; emptyTrash frees them', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-quota-'));
  const stack = await startLocalStack(dir, {
    defaults: { tenantQuotaBytes: PNG.byteLength },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const record = await uploadPng(stack.files, principal);
    await stack.files.trash(record.id, { principal });
    await expectRejectsCode(
      stack.files.createUpload(
        {
          filename: 'extra.png',
          mimeType: 'image/png',
          bytes: PNG.byteLength,
        },
        { principal },
      ),
      'QUOTA_EXCEEDED',
    );

    const dry = await stack.files.emptyTrash({ principal }, { dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.filesPurged, 1);
    assert.equal(dry.bytesPurged, PNG.byteLength);
    await stack.files.get(record.id, { principal }, { includeTrashed: true });

    const emptied = await stack.files.emptyTrash({ principal });
    assert.equal(emptied.dryRun, false);
    assert.equal(emptied.filesPurged, 1);
    await expectRejectsCode(
      stack.files.get(record.id, { principal }, { includeTrashed: true }),
      'FILE_NOT_FOUND',
    );

    const again = await uploadPng(stack.files, principal, {
      filename: 'after.png',
    });
    assert.equal(again.bytes, PNG.byteLength);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('trashed files never appear in semantic search; embeddings survive restore', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-search-'));
  const gemini = createMockGemini();
  const opened = await openSearchFiles(dir, gemini);
  try {
    const body = new TextEncoder().encode('beach sunset over calm sea');
    const session = await opened.files.createUpload(
      {
        filename: 'beach.csv',
        mimeType: 'text/csv',
        bytes: body.byteLength,
        describe: true,
      },
      { principal },
    );
    await opened.files.writePart(session.id, 1, body, { principal });
    const record = await opened.files.completeUpload(
      session.id,
      {},
      { principal },
    );
    const before = await opened.files.semanticSearch(
      { query: 'beach sunset', minScore: 0.4 },
      { principal },
    );
    assert.ok(before.items.some((item) => item.file.id === record.id));

    await opened.files.trash(record.id, { principal });
    const hidden = await opened.files.semanticSearch(
      { query: 'beach sunset', minScore: 0.4 },
      { principal },
    );
    assert.equal(
      hidden.items.some((item) => item.file.id === record.id),
      false,
    );

    await opened.files.restore(record.id, { principal });
    const after = await opened.files.semanticSearch(
      { query: 'beach sunset', minScore: 0.4 },
      { principal },
    );
    assert.ok(after.items.some((item) => item.file.id === record.id));
  } finally {
    await opened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('emptyTrash respects tenant scope and ownerId; dryRun deletes nothing', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-empty-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const mine = await uploadPng(stack.files, principal, {
      filename: 'mine.png',
    });
    const theirs = await uploadPng(stack.files, other, {
      filename: 'theirs.png',
    });
    const otherTenant = { id: 'user-z', tenantId: 'tenant-z' };
    const foreignFile = await uploadPng(stack.files, otherTenant, {
      filename: 'foreign.png',
    });
    await stack.files.trash(mine.id, { principal });
    await stack.files.trash(theirs.id, { principal: other });
    await stack.files.trash(foreignFile.id, { principal: otherTenant });

    const dry = await stack.files.emptyTrash(
      { principal },
      { ownerId: principal.id, dryRun: true },
    );
    assert.equal(dry.filesPurged, 1);
    assert.equal(dry.items[0]?.fileId, mine.id);

    const stillThere = await stack.files.get(
      mine.id,
      { principal },
      { includeTrashed: true },
    );
    assert.ok(stillThere.trashedAt);

    const purgedMine = await stack.files.emptyTrash(
      { principal },
      { ownerId: principal.id },
    );
    assert.equal(purgedMine.filesPurged, 1);
    await expectRejectsCode(
      stack.files.get(mine.id, { principal }, { includeTrashed: true }),
      'FILE_NOT_FOUND',
    );
    const kept = await stack.files.get(
      theirs.id,
      { principal: other },
      { includeTrashed: true },
    );
    assert.ok(kept.trashedAt);
    const foreignKept = await stack.files.get(
      foreignFile.id,
      { principal: otherTenant },
      { includeTrashed: true },
    );
    assert.ok(foreignKept.trashedAt);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
