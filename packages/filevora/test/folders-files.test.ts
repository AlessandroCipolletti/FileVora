/**
 * 1.10.0 file parent and display name (ADR 0042 step 03).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isFileSdkError } from '../dist/errors/error.js';
import { openSqlite } from '../dist/metadata/sqlite.js';
import { displayNameForInsert } from '../dist/server/folder-name.js';
import type { Files } from '../dist/server/index.js';
import { isDeduplicatedCreateUpload } from '../dist/types/index.js';
import { WEBHOOK_EVENT_NAMES } from '../dist/webhooks/deliver.js';
import { startLocalStack } from './local-stack.ts';
import { PNG, uploadPng } from './trash-helpers.ts';

const ctx = { principal: { id: 'user-a', tenantId: 'tenant-a' } };

async function rejectsCode(run: () => Promise<unknown>, code: string) {
  try {
    await run();
  } catch (error) {
    assert.ok(isFileSdkError(error));
    assert.equal(error.code, code);
    return;
  }
  assert.fail(`expected ${code}`);
}

async function withFolders(
  folders: boolean,
  run: (files: Files, dir: string) => Promise<void>,
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-fld-file-'));
  const stack = await startLocalStack(dir, { defaults: { folders } });
  try {
    await run(stack.files, dir);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function assetCount(dir: string): Promise<number> {
  const file = path.join(dir, 'meta.sqlite');
  if (!existsSync(file)) return 0;
  const sql = openSqlite(file);
  try {
    const table = await sql.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'filevora_assets'`,
    );
    if (!table) return 0;
    const row = await sql.get<{ count: number }>(
      'SELECT COUNT(*) AS count FROM filevora_assets',
    );
    return Number(row?.count ?? 0);
  } finally {
    await sql.close();
  }
}

async function assetRow(dir: string, id: string) {
  const sql = openSqlite(path.join(dir, 'meta.sqlite'));
  try {
    return await sql.get<{
      parent_id: string | null;
      display_name: string;
      original_name: string;
      original_object_key: string | null;
    }>(
      `SELECT parent_id, display_name, original_name, original_object_key
       FROM filevora_assets WHERE id = ?`,
      [id],
    );
  } finally {
    await sql.close();
  }
}

async function eventsOf(dir: string, type: string) {
  const sql = openSqlite(path.join(dir, 'meta.sqlite'));
  try {
    return await sql.all<{ file_id: string | null; payload_json: string }>(
      'SELECT file_id, payload_json FROM filevora_events WHERE type = ?',
      [type],
    );
  } finally {
    await sql.close();
  }
}

function pngChecksum(): string {
  return createHash('sha256').update(PNG).digest('hex');
}

async function putPng(
  files: Files,
  opts: {
    filename: string;
    parentId?: string | null;
    checksum?: string;
    onDuplicate?: 'store' | 'share' | 'return-existing';
  },
) {
  const created = await files.createUpload(
    {
      filename: opts.filename,
      mimeType: 'image/png',
      bytes: PNG.byteLength,
      ...(opts.parentId !== undefined ? { parentId: opts.parentId } : {}),
      ...(opts.checksum ? { checksum: opts.checksum } : {}),
      ...(opts.onDuplicate ? { onDuplicate: opts.onDuplicate } : {}),
    },
    ctx,
  );
  if (isDeduplicatedCreateUpload(created)) return created.file;
  await files.writePart(created.id, 1, PNG, ctx);
  return files.completeUpload(created.id, {}, ctx);
}

test('displayNameForInsert trims, stores the id when empty, and rejects illegal names', () => {
  assert.equal(displayNameForInsert('  notes.txt  ', 'file_1'), 'notes.txt');
  assert.equal(displayNameForInsert('', 'file_1'), 'file_1');
  assert.equal(displayNameForInsert('   ', 'file_1'), 'file_1');
  assert.equal(displayNameForInsert(undefined, 'file_1'), 'file_1');
  for (const name of ['..', 'a/b', 'a\\b', 'a'.repeat(256)]) {
    assert.throws(
      () => displayNameForInsert(name, 'file_1'),
      (error: unknown) => {
        assert.ok(isFileSdkError(error));
        assert.equal(error.code, 'FILE_NAME_INVALID');
        return true;
      },
    );
  }
});

test('upload filename is the display name; a blank filename stores the asset id', async () => {
  await withFolders(false, async (files, dir) => {
    const uploaded = await uploadPng(files, ctx.principal, {
      filename: 'notes.txt',
    });
    assert.equal(uploaded.displayName, 'notes.txt');
    assert.equal(uploaded.originalName, 'notes.txt');
    assert.equal(uploaded.parentId, null);
    const stored = await assetRow(dir, uploaded.id);
    assert.equal(stored?.display_name, 'notes.txt');

    const blank = await files.createUpload(
      {
        filename: '   ',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
      },
      ctx,
    );
    const row = await files.get(blank.fileId, ctx);
    assert.equal(row.displayName, row.id);
    assert.equal(row.originalName, 'file');
    const blankStored = await assetRow(dir, row.id);
    assert.equal(blankStored?.display_name, row.id);

    const before = await assetCount(dir);
    await rejectsCode(
      () =>
        files.createUpload(
          { filename: '..', mimeType: 'image/png', bytes: PNG.byteLength },
          ctx,
        ),
      'FILE_NAME_INVALID',
    );
    assert.equal(await assetCount(dir), before);
  });
});

test('parentId while folders are off does not insert', async () => {
  await withFolders(false, async (files, dir) => {
    await rejectsCode(
      () =>
        files.createUpload(
          {
            filename: 'notes.txt',
            mimeType: 'image/png',
            bytes: PNG.byteLength,
            parentId: 'fld_missing',
          },
          ctx,
        ),
      'FOLDERS_DISABLED',
    );
    assert.equal(await assetCount(dir), 0);
    await rejectsCode(
      () => files.moveFile('file_missing', { parentId: null }, ctx),
      'FOLDERS_DISABLED',
    );
    assert.equal(await assetCount(dir), 0);
  });
});

test('parentId places the file and a file id is not a parent', async () => {
  await withFolders(true, async (files) => {
    const folder = await files.createFolder({ name: 'Docs' }, ctx);
    const created = await files.createUpload(
      {
        filename: 'notes.txt',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
        parentId: folder.id,
      },
      ctx,
    );
    const file = await files.get(created.fileId, ctx);
    assert.equal(file.parentId, folder.id);
    assert.equal(file.displayName, 'notes.txt');

    const note = await files.createTextFile(
      { text: 'hello', name: 'note.txt' },
      ctx,
    );
    await rejectsCode(
      () =>
        files.createUpload(
          {
            filename: 'other.txt',
            mimeType: 'image/png',
            bytes: PNG.byteLength,
            parentId: note.id,
          },
          ctx,
        ),
      'FOLDER_NOT_FOUND',
    );
    assert.equal((await files.get(note.id, ctx)).parentId, null);
  });
});

test('a file can sit in a folder at depth 32', async () => {
  await withFolders(true, async (files) => {
    let parentId: string | null = null;
    for (let depth = 1; depth <= 32; depth += 1) {
      const folder = await files.createFolder(
        {
          name: `d${depth}`,
          ...(parentId ? { parentId } : {}),
        },
        ctx,
      );
      parentId = folder.id;
    }
    assert.ok(parentId);
    const created = await files.createTextFile(
      { text: 'deep', name: 'deep.txt', parentId },
      ctx,
    );
    assert.equal(created.parentId, parentId);
    assert.equal((await files.get(created.id, ctx)).parentId, parentId);
  });
});

test('idempotent replay keeps the original parent', async () => {
  await withFolders(true, async (files, dir) => {
    const first = await files.createFolder({ name: 'First' }, ctx);
    const second = await files.createFolder({ name: 'Second' }, ctx);
    const created = await files.createUpload(
      {
        filename: 'notes.txt',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
        idempotencyKey: 'same-upload',
        parentId: first.id,
      },
      ctx,
    );
    const replay = await files.createUpload(
      {
        filename: 'notes.txt',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
        idempotencyKey: 'same-upload',
        parentId: second.id,
      },
      ctx,
    );
    assert.equal(replay.fileId, created.fileId);
    const file = await files.get(created.fileId, ctx);
    assert.equal(file.parentId, first.id);
    assert.equal(file.displayName, 'notes.txt');
    assert.equal(await assetCount(dir), 1);
    const stored = await assetRow(dir, created.fileId);
    assert.equal(stored?.parent_id, first.id);
    assert.equal(stored?.display_name, 'notes.txt');
  });
});

test('dedup return-existing does not move or rename; share keeps the new parent and name', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-fld-dedup-'));
  const stack = await startLocalStack(dir, {
    defaults: { folders: true },
    dedup: { mode: 'return-existing', instantUpload: true, scope: 'owner' },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const home = await stack.files.createFolder({ name: 'Home' }, ctx);
    const other = await stack.files.createFolder({ name: 'Other' }, ctx);
    const first = await putPng(stack.files, {
      filename: 'keep.png',
      parentId: home.id,
    });
    assert.equal(first.displayName, 'keep.png');
    assert.equal(first.parentId, home.id);
    const again = await stack.files.createUpload(
      {
        filename: 'renamed.png',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
        checksum: pngChecksum(),
        parentId: other.id,
        onDuplicate: 'return-existing',
      },
      ctx,
    );
    assert.ok(isDeduplicatedCreateUpload(again));
    assert.equal(again.file.id, first.id);
    const kept = await stack.files.get(first.id, ctx);
    assert.equal(kept.parentId, home.id);
    assert.equal(kept.displayName, 'keep.png');
    assert.equal(kept.originalName, 'keep.png');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }

  const shareDir = mkdtempSync(path.join(tmpdir(), 'filevora-fld-share-'));
  const share = await startLocalStack(shareDir, {
    defaults: { folders: true },
    dedup: { mode: 'share', instantUpload: true, scope: 'owner' },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const home = await share.files.createFolder({ name: 'Home' }, ctx);
    const other = await share.files.createFolder({ name: 'Other' }, ctx);
    const first = await putPng(share.files, {
      filename: 'keep.png',
      parentId: home.id,
    });
    const placed = await share.files.createUpload(
      {
        filename: 'placed.png',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
        checksum: pngChecksum(),
        parentId: other.id,
        onDuplicate: 'share',
      },
      ctx,
    );
    assert.ok(isDeduplicatedCreateUpload(placed));
    assert.notEqual(placed.file.id, first.id);
    assert.equal(placed.file.parentId, other.id);
    assert.equal(placed.file.displayName, 'placed.png');
    assert.equal(placed.file.originalName, 'placed.png');
    const kept = await share.files.get(first.id, ctx);
    assert.equal(kept.parentId, home.id);
    assert.equal(kept.displayName, 'keep.png');
    const stored = await assetRow(shareDir, placed.file.id);
    assert.equal(stored?.parent_id, other.id);
    assert.equal(stored?.display_name, 'placed.png');

    const blank = await share.files.createUpload(
      {
        filename: '   ',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
        checksum: pngChecksum(),
        parentId: home.id,
        onDuplicate: 'share',
      },
      ctx,
    );
    assert.ok(isDeduplicatedCreateUpload(blank));
    assert.notEqual(blank.file.id, first.id);
    assert.equal(blank.file.displayName, blank.file.id);
    assert.equal(blank.file.originalName, 'file');
    assert.equal(blank.file.parentId, home.id);
    const blankStored = await assetRow(shareDir, blank.file.id);
    assert.equal(blankStored?.display_name, blank.file.id);
    assert.equal(blankStored?.parent_id, home.id);
  } finally {
    await share.files.close();
    await share.closeEmulator();
    rmSync(shareDir, { recursive: true, force: true });
  }
});

test('moveFile changes only parent_id', async () => {
  await withFolders(true, async (files, dir) => {
    const home = await files.createFolder({ name: 'Home' }, ctx);
    const other = await files.createFolder({ name: 'Other' }, ctx);
    const uploaded = await uploadPng(files, ctx.principal, {
      filename: 'notes.txt',
    });
    const before = await assetRow(dir, uploaded.id);
    assert.ok(before?.original_object_key);
    const variants = (await files.get(uploaded.id, ctx)).variants.map(
      (variant) => variant.id,
    );
    const moved = await files.moveFile(uploaded.id, { parentId: home.id }, ctx);
    assert.equal(moved.parentId, home.id);
    assert.equal(moved.originalName, 'notes.txt');
    assert.equal(moved.displayName, 'notes.txt');
    const after = await assetRow(dir, uploaded.id);
    assert.equal(after?.parent_id, home.id);
    assert.equal(after?.original_name, before?.original_name);
    assert.equal(after?.display_name, before?.display_name);
    assert.equal(after?.original_object_key, before?.original_object_key);
    assert.deepEqual(
      (await files.get(uploaded.id, ctx)).variants.map((variant) => variant.id),
      variants,
    );

    const rooted = await files.moveFile(uploaded.id, { parentId: null }, ctx);
    assert.equal(rooted.parentId, null);
    const back = await files.moveFile(uploaded.id, { parentId: other.id }, ctx);
    assert.equal(back.parentId, other.id);

    await rejectsCode(
      () => files.moveFile(home.id, { parentId: null }, ctx),
      'FILE_NOT_FOUND',
    );
    await rejectsCode(
      () => files.moveFile('file_missing', { parentId: null }, ctx),
      'FILE_NOT_FOUND',
    );
    await rejectsCode(
      () => files.moveFile(uploaded.id, { parentId: uploaded.id }, ctx),
      'FOLDER_NOT_FOUND',
    );
    assert.equal((await files.get(uploaded.id, ctx)).parentId, other.id);

    const events = await eventsOf(dir, 'file.moved');
    assert.ok(events.length >= 1);
    for (const event of events) {
      assert.equal(event.file_id, uploaded.id);
      const payload = JSON.parse(event.payload_json) as {
        fileId?: string;
        parentId?: string;
      };
      assert.equal(payload.fileId, uploaded.id);
      assert.equal('parentId' in payload, false);
    }
    assert.equal(
      (WEBHOOK_EVENT_NAMES as readonly string[]).includes('file.moved'),
      false,
    );
  });
});

test('createFolder does not change quota usedBytes', async () => {
  await withFolders(true, async (files) => {
    await files.createTextFile({ text: 'hello', name: 'note.txt' }, ctx);
    const before = await files.getUsage(ctx, { fresh: true });
    assert.ok(before.quota.usedBytes > 0);
    const folder = await files.createFolder({ name: 'Docs' }, ctx);
    const created = await files.getUsage(ctx, { fresh: true });
    assert.equal(created.quota.usedBytes, before.quota.usedBytes);
    await files.renameFolder(folder.id, { name: 'Renamed' }, ctx);
    await files.moveFolder(folder.id, { parentId: null }, ctx);
    const after = await files.getUsage(ctx, { fresh: true });
    assert.equal(after.quota.usedBytes, before.quota.usedBytes);
  });
});

test('URL import stores the path filename, or the asset id when the URL has none', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('x');
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-fld-url-'));
  const stack = await startLocalStack(dir, {
    defaults: { folders: true },
    processing: { mode: 'sync', spawn: 'never' },
    remote: {
      allowPrivate: true,
      allowedPorts: [port, 80, 443],
      connectTimeoutMs: 500,
      timeoutMs: 5_000,
      maxRedirects: 0,
    },
  });
  try {
    const folder = await stack.files.createFolder({ name: 'Imports' }, ctx);
    const named = await stack.files.createFromUrl(
      { url: `http://127.0.0.1:${port}/notes.txt`, parentId: folder.id },
      ctx,
    );
    assert.equal(named.displayName, 'notes.txt');
    assert.equal(named.originalName, 'notes.txt');
    assert.equal(named.parentId, folder.id);
    const bare = await stack.files.createFromUrl(
      { url: `http://127.0.0.1:${port}/` },
      ctx,
    );
    assert.equal(bare.displayName, bare.id);
    assert.equal(bare.originalName, 'remote');
    assert.equal(bare.parentId, null);
  } finally {
    server.closeAllConnections?.();
    server.close();
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

const TINY_PDF = new TextEncoder().encode('%PDF-1.1\n');

async function uploadTinyPdf(files: Files, filename: string) {
  const created = await files.createUpload(
    {
      filename,
      mimeType: 'application/pdf',
      bytes: TINY_PDF.byteLength,
    },
    ctx,
  );
  if (isDeduplicatedCreateUpload(created)) return created.file;
  await files.writePart(created.id, 1, TINY_PDF, ctx);
  return files.completeUpload(created.id, {}, ctx);
}

test('pdf split and merge place new rows with parentId', async () => {
  await withFolders(true, async (files, dir) => {
    const folder = await files.createFolder({ name: 'Docs' }, ctx);
    const left = await uploadTinyPdf(files, 'left.pdf');
    const right = await uploadTinyPdf(files, 'right.pdf');
    const split = await files.splitPdf(
      left.id,
      [[1], [2]],
      ctx,
      undefined,
      folder.id,
    );
    assert.equal(split.fileIds.length, 2);
    for (const id of split.fileIds) {
      const row = await files.get(id, ctx);
      assert.equal(row.parentId, folder.id);
      assert.equal(row.displayName, 'split.pdf');
      assert.equal(row.originalName, 'split.pdf');
      const stored = await assetRow(dir, id);
      assert.equal(stored?.parent_id, folder.id);
      assert.equal(stored?.display_name, 'split.pdf');
    }
    const rooted = await files.splitPdf(left.id, [[1]], ctx);
    const rootedId = rooted.fileIds[0];
    assert.ok(rootedId);
    assert.equal((await files.get(rootedId, ctx)).parentId, null);

    const merged = await files.mergePdfs(
      [left.id, right.id],
      ctx,
      undefined,
      folder.id,
    );
    const mergedRow = await files.get(merged.fileId, ctx);
    assert.equal(mergedRow.parentId, folder.id);
    assert.equal(mergedRow.displayName, 'merged.pdf');
    assert.equal(mergedRow.originalName, 'merged.pdf');
    const mergedStored = await assetRow(dir, merged.fileId);
    assert.equal(mergedStored?.parent_id, folder.id);
    assert.equal(mergedStored?.display_name, 'merged.pdf');
  });

  await withFolders(false, async (files, dir) => {
    const source = await uploadTinyPdf(files, 'source.pdf');
    const before = await assetCount(dir);
    await rejectsCode(
      () => files.splitPdf(source.id, [[1]], ctx, undefined, 'fld_missing'),
      'FOLDERS_DISABLED',
    );
    await rejectsCode(
      () =>
        files.mergePdfs([source.id, source.id], ctx, undefined, 'fld_missing'),
      'FOLDERS_DISABLED',
    );
    assert.equal(await assetCount(dir), before);
  });
});
