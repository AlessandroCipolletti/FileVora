/**
 * 1.10.0 folder delete, trash, and restore (ADR 0042 step 05).
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isFileSdkError } from '../dist/errors/error.js';
import { openSqlite } from '../dist/metadata/sqlite.js';
import type { Files } from '../dist/server/index.js';
import { WEBHOOK_EVENT_NAMES } from '../dist/webhooks/deliver.js';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './trash-helpers.ts';

const ctx = { principal: { id: 'user-a', tenantId: 'tenant-a' } };
const otherCtx = { principal: { id: 'user-b', tenantId: 'tenant-b' } };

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
  extra: { trash?: { enabled: boolean } } = {},
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-fld-del-'));
  const stack = await startLocalStack(dir, {
    defaults: { folders },
    ...extra,
  });
  try {
    await run(stack.files, dir);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function assetRow(dir: string, id: string) {
  const sql = openSqlite(path.join(dir, 'meta.sqlite'));
  try {
    return await sql.get<{
      parent_id: string | null;
      original_object_key: string | null;
      trashed_at: string | null;
      updated_at: string;
      bytes: number;
    }>(
      `SELECT parent_id, original_object_key, trashed_at, updated_at, bytes
       FROM filevora_assets WHERE id = ?`,
      [id],
    );
  } finally {
    await sql.close();
  }
}

async function folderRow(dir: string, id: string) {
  const sql = openSqlite(path.join(dir, 'meta.sqlite'));
  try {
    return await sql.get<{
      parent_id: string | null;
      trashed_at: string | null;
      name: string;
    }>(
      'SELECT parent_id, trashed_at, name FROM filevora_folders WHERE id = ?',
      [id],
    );
  } finally {
    await sql.close();
  }
}

async function embeddingCount(dir: string, id: string): Promise<number> {
  const sql = openSqlite(path.join(dir, 'meta.sqlite'));
  try {
    const row = await sql.get<{ n: number | string }>(
      'SELECT COUNT(*) AS n FROM filevora_asset_embeddings WHERE asset_id = ?',
      [id],
    );
    return Number(row?.n ?? 0);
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

async function placePng(files: Files, parentId: string, filename: string) {
  const uploaded = await uploadPng(files, ctx.principal, { filename });
  return files.moveFile(uploaded.id, { parentId }, ctx);
}

test('deleteFolder reattaches a file and a subfolder and keeps bytes', async () => {
  await withFolders(
    true,
    async (files, dir) => {
      const home = await files.createFolder({ name: 'Home' }, ctx);
      const docs = await files.createFolder(
        { name: 'Docs', parentId: home.id },
        ctx,
      );
      const nested = await files.createFolder(
        { name: 'Nested', parentId: docs.id },
        ctx,
      );
      const uploaded = await placePng(files, docs.id, 'notes.txt');
      const trashedUpload = await placePng(files, docs.id, 'old.txt');
      await files.trash(trashedUpload.id, ctx);
      const nestedFile = await placePng(files, nested.id, 'inside.txt');
      const before = await assetRow(dir, uploaded.id);
      const trashedBefore = await assetRow(dir, trashedUpload.id);
      assert.ok(before?.original_object_key);
      assert.ok(trashedBefore?.trashed_at);
      const variants = (await files.get(uploaded.id, ctx)).variants.map(
        (variant) => variant.id,
      );
      const embeddings = await embeddingCount(dir, uploaded.id);
      const usage = await files.getUsage(ctx, { fresh: true });

      const foreign = await files.createFolder({ name: 'Foreign' }, otherCtx);
      await rejectsCode(
        () => files.deleteFolder(foreign.id, ctx),
        'FOLDER_NOT_FOUND',
      );
      assert.equal((await folderRow(dir, foreign.id))?.name, 'Foreign');

      const result = await files.deleteFolder(docs.id, ctx);
      assert.deepEqual(result, {
        id: docs.id,
        reattachedFiles: 2,
        reattachedFolders: 1,
      });

      const got = await files.get(uploaded.id, ctx);
      assert.equal(got.parentId, home.id);
      assert.deepEqual(
        got.variants.map((variant) => variant.id),
        variants,
      );
      const after = await assetRow(dir, uploaded.id);
      assert.equal(after?.parent_id, home.id);
      assert.equal(after?.original_object_key, before?.original_object_key);
      assert.equal(after?.bytes, before?.bytes);
      assert.equal(await embeddingCount(dir, uploaded.id), embeddings);

      const trashedAfter = await assetRow(dir, trashedUpload.id);
      assert.equal(trashedAfter?.parent_id, home.id);
      assert.equal(trashedAfter?.trashed_at, trashedBefore?.trashed_at);
      assert.equal(
        trashedAfter?.original_object_key,
        trashedBefore?.original_object_key,
      );
      const trashedGot = await files.get(trashedUpload.id, ctx, {
        includeTrashed: true,
      });
      assert.equal(trashedGot.parentId, home.id);

      const nestedRow = await folderRow(dir, nested.id);
      assert.equal(nestedRow?.parent_id, home.id);
      assert.equal(await folderRow(dir, docs.id), undefined);
      assert.equal((await files.get(nestedFile.id, ctx)).parentId, nested.id);
      const inHome = await files.list({ parent: home.id }, ctx);
      assert.deepEqual(
        inHome.items.map((item) => item.id),
        [uploaded.id],
      );
      const trashedInHome = await files.list(
        { parent: home.id, trashed: 'only' },
        ctx,
      );
      assert.deepEqual(
        trashedInHome.items.map((item) => item.id),
        [trashedUpload.id],
      );
      const liveFolders = await files.listFolders({ parent: home.id }, ctx);
      assert.deepEqual(
        liveFolders.items.map((item) => item.id),
        [nested.id],
      );

      const usageAfter = await files.getUsage(ctx, { fresh: true });
      assert.equal(usageAfter.quota.usedBytes, usage.quota.usedBytes);

      const events = await eventsOf(dir, 'folder.deleted');
      assert.equal(events.length, 1);
      assert.equal(events[0]?.file_id, null);
      const payload = JSON.parse(events[0]?.payload_json ?? '{}') as {
        event?: string;
        folderId?: string;
      };
      assert.equal(payload.event, 'folder.deleted');
      assert.equal(payload.folderId, docs.id);
      assert.equal('parentId' in payload, false);
      assert.equal('fileId' in payload, false);
      assert.equal(
        (WEBHOOK_EVENT_NAMES as readonly string[]).includes('folder.deleted'),
        false,
      );

      await rejectsCode(
        () => files.deleteFolder(docs.id, ctx),
        'FOLDER_NOT_FOUND',
      );
      await rejectsCode(
        () => files.deleteFolder('fld_missing', ctx),
        'FOLDER_NOT_FOUND',
      );
    },
    { trash: { enabled: true } },
  );
});

test('trashFolder hides the folder and leaves children in place', async () => {
  await withFolders(true, async (files, dir) => {
    const docs = await files.createFolder({ name: 'Docs' }, ctx);
    const nested = await files.createFolder(
      { name: 'Nested', parentId: docs.id },
      ctx,
    );
    const uploaded = await placePng(files, docs.id, 'notes.txt');
    const before = await assetRow(dir, uploaded.id);
    const nestedBefore = await folderRow(dir, nested.id);

    const trashed = await files.trashFolder(docs.id, ctx);
    assert.equal(trashed.id, docs.id);
    assert.ok(trashed.trashedAt);

    const fileAfter = await assetRow(dir, uploaded.id);
    assert.equal(fileAfter?.parent_id, docs.id);
    assert.equal(fileAfter?.parent_id, before?.parent_id);
    assert.equal(fileAfter?.trashed_at, null);
    const nestedAfter = await folderRow(dir, nested.id);
    assert.equal(nestedAfter?.parent_id, docs.id);
    assert.equal(nestedAfter?.parent_id, nestedBefore?.parent_id);
    assert.equal(nestedAfter?.trashed_at, null);

    const all = await files.list({}, ctx);
    assert.ok(all.items.some((item) => item.id === uploaded.id));
    const inFolder = await files.list({ parent: docs.id }, ctx);
    assert.deepEqual(
      inFolder.items.map((item) => item.id),
      [uploaded.id],
    );
    assert.equal(inFolder.items[0]?.parentId, docs.id);
    const childFolders = await files.listFolders({ parent: docs.id }, ctx);
    assert.deepEqual(
      childFolders.items.map((item) => item.id),
      [nested.id],
    );
    const atRoot = await files.list({ parent: 'root' }, ctx);
    assert.equal(
      atRoot.items.some((item) => item.id === uploaded.id),
      false,
    );

    const live = await files.listFolders({ parent: 'root' }, ctx);
    assert.equal(
      live.items.some((item) => item.id === docs.id),
      false,
    );
    const only = await files.listFolders(
      { parent: 'root', trashed: 'only' },
      ctx,
    );
    assert.ok(only.items.some((item) => item.id === docs.id));
    assert.equal((await files.get(uploaded.id, ctx)).parentId, docs.id);

    const restored = await files.restoreFolder(docs.id, ctx);
    assert.equal(restored.trashedAt, null);
    const liveAgain = await files.listFolders({ parent: 'root' }, ctx);
    assert.ok(liveAgain.items.some((item) => item.id === docs.id));
    const still = await files.list({ parent: docs.id }, ctx);
    assert.deepEqual(
      still.items.map((item) => item.id),
      [uploaded.id],
    );
    assert.equal((await assetRow(dir, uploaded.id))?.parent_id, docs.id);
    assert.equal((await folderRow(dir, nested.id))?.parent_id, docs.id);

    const trashedEvents = await eventsOf(dir, 'folder.trashed');
    assert.equal(trashedEvents.length, 1);
    assert.equal(trashedEvents[0]?.file_id, null);
    const trashedPayload = JSON.parse(
      trashedEvents[0]?.payload_json ?? '{}',
    ) as { event?: string; folderId?: string };
    assert.equal(trashedPayload.event, 'folder.trashed');
    assert.equal(trashedPayload.folderId, docs.id);
    assert.equal('parentId' in trashedPayload, false);
    assert.equal('fileId' in trashedPayload, false);

    const restoredEvents = await eventsOf(dir, 'folder.restored');
    assert.equal(restoredEvents.length, 1);
    assert.equal(restoredEvents[0]?.file_id, null);
    const restoredPayload = JSON.parse(
      restoredEvents[0]?.payload_json ?? '{}',
    ) as { event?: string; folderId?: string };
    assert.equal(restoredPayload.event, 'folder.restored');
    assert.equal(restoredPayload.folderId, docs.id);
    assert.equal('parentId' in restoredPayload, false);

    const names = WEBHOOK_EVENT_NAMES as readonly string[];
    assert.equal(names.includes('folder.trashed'), false);
    assert.equal(names.includes('folder.restored'), false);
    assert.equal(names.includes('folder.deleted'), false);
  });
});

test('file trash and restore leave parent_id unchanged', async () => {
  await withFolders(true, async (files, dir) => {
    const docs = await files.createFolder({ name: 'Docs' }, ctx);
    const uploaded = await placePng(files, docs.id, 'notes.txt');
    const before = await assetRow(dir, uploaded.id);
    assert.equal(before?.parent_id, docs.id);

    const trashed = await files.trash(uploaded.id, ctx);
    assert.equal(trashed.parentId, docs.id);
    const whileTrashed = await assetRow(dir, uploaded.id);
    assert.equal(whileTrashed?.parent_id, docs.id);
    assert.ok(whileTrashed?.trashed_at);

    const restored = await files.restore(uploaded.id, ctx);
    assert.equal(restored.parentId, docs.id);
    const after = await assetRow(dir, uploaded.id);
    assert.equal(after?.parent_id, docs.id);
    assert.equal(after?.trashed_at, null);
    assert.equal((await files.get(uploaded.id, ctx)).parentId, docs.id);
  });
});

test('folders off: delete throws FOLDERS_DISABLED and writes nothing', async () => {
  await withFolders(false, async (files, dir) => {
    let authorized = false;
    const gated = {
      ...ctx,
      authorize: async () => {
        authorized = true;
        return true;
      },
    };
    await rejectsCode(
      () => files.deleteFolder('fld_missing', gated),
      'FOLDERS_DISABLED',
    );
    await rejectsCode(
      () => files.trashFolder('fld_missing', gated),
      'FOLDERS_DISABLED',
    );
    await rejectsCode(
      () => files.restoreFolder('fld_missing', gated),
      'FOLDERS_DISABLED',
    );
    assert.equal(authorized, false);
    assert.equal(existsSync(path.join(dir, 'meta.sqlite')), false);
  });
});

test('folder delete, trash, and restore honor authorize', async () => {
  await withFolders(true, async (files, dir) => {
    const docs = await files.createFolder({ name: 'Docs' }, ctx);
    const seen: string[] = [];
    const deny = {
      ...ctx,
      authorize: async (input: { operation: string }) => {
        seen.push(input.operation);
        return false;
      },
    };
    await rejectsCode(() => files.deleteFolder(docs.id, deny), 'FORBIDDEN');
    await rejectsCode(() => files.trashFolder(docs.id, deny), 'FORBIDDEN');
    await rejectsCode(() => files.restoreFolder(docs.id, deny), 'FORBIDDEN');
    assert.deepEqual(seen, ['folder.delete', 'folder.trash', 'folder.restore']);
    const row = await folderRow(dir, docs.id);
    assert.equal(row?.name, 'Docs');
    assert.equal(row?.trashed_at, null);
    const page = await files.listFolders({ parent: 'root' }, ctx);
    assert.deepEqual(
      page.items.map((item) => item.id),
      [docs.id],
    );
  });
});

test('a missing parent reads as null and is not rewritten', async () => {
  await withFolders(true, async (files, dir) => {
    const docs = await files.createFolder({ name: 'Docs' }, ctx);
    const uploaded = await placePng(files, docs.id, 'notes.txt');
    const before = await assetRow(dir, uploaded.id);
    assert.equal(before?.parent_id, docs.id);
    const sql = openSqlite(path.join(dir, 'meta.sqlite'));
    try {
      await sql.run('UPDATE filevora_assets SET parent_id = ? WHERE id = ?', [
        'fld_missingparent',
        uploaded.id,
      ]);
    } finally {
      await sql.close();
    }

    const got = await files.get(uploaded.id, ctx);
    assert.equal(got.parentId, null);
    const many = await files.getMany([uploaded.id], ctx);
    assert.equal(many[0]?.parentId, null);
    const listed = await files.list({}, ctx);
    assert.equal(
      listed.items.find((item) => item.id === uploaded.id)?.parentId,
      null,
    );
    const after = await assetRow(dir, uploaded.id);
    assert.equal(after?.parent_id, 'fld_missingparent');
    assert.equal(after?.updated_at, before?.updated_at);

    await files.trashFolder(docs.id, ctx);
    const held = await placePng(files, docs.id, 'kept.txt');
    assert.equal((await files.get(held.id, ctx)).parentId, docs.id);
    assert.equal((await assetRow(dir, held.id))?.parent_id, docs.id);
  });
});

test('deleteFolder refuses a child name that is already used at the destination', async () => {
  await withFolders(true, async (files, dir) => {
    const album = await files.createFolder({ name: 'Album' }, ctx);
    const photos = await files.createFolder({ name: 'Photos' }, ctx);
    const nested = await files.createFolder(
      { name: 'Photos', parentId: album.id },
      ctx,
    );
    const uploaded = await placePng(files, album.id, 'a.png');
    await rejectsCode(
      () => files.deleteFolder(album.id, ctx),
      'FOLDER_NAME_TAKEN',
    );
    assert.equal((await folderRow(dir, album.id))?.name, 'Album');
    assert.equal((await folderRow(dir, nested.id))?.parent_id, album.id);
    assert.equal((await assetRow(dir, uploaded.id))?.parent_id, album.id);
    assert.equal((await folderRow(dir, photos.id))?.parent_id, null);
    assert.equal((await eventsOf(dir, 'folder.deleted')).length, 0);
  });
});

test('deleteFolder lets a child keep the deleted folder name', async () => {
  await withFolders(true, async (files, dir) => {
    const docs = await files.createFolder({ name: 'Docs' }, ctx);
    const nested = await files.createFolder(
      { name: 'Docs', parentId: docs.id },
      ctx,
    );
    const result = await files.deleteFolder(docs.id, ctx);
    assert.equal(result.reattachedFolders, 1);
    const row = await folderRow(dir, nested.id);
    assert.equal(row?.parent_id, null);
    assert.equal(row?.name, 'Docs');
    assert.equal(await folderRow(dir, docs.id), undefined);
  });
});
