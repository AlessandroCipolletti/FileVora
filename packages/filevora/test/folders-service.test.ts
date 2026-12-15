/**
 * 1.10.0 folder service: names, parent lock, cycle, depth, events (ADR 0042 step 02).
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isFileSdkError } from '../dist/errors/error.js';
import { openSqlite } from '../dist/metadata/sqlite.js';
import { assertFileDisplayName } from '../dist/server/folder-name.js';
import type { Files } from '../dist/server/index.js';
import { WEBHOOK_EVENT_NAMES } from '../dist/webhooks/deliver.js';
import { startLocalStack } from './local-stack.ts';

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
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-fld-'));
  const stack = await startLocalStack(dir, { defaults: { folders } });
  try {
    await run(stack.files, dir);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function folderCount(dir: string): Promise<number> {
  const file = path.join(dir, 'meta.sqlite');
  if (!existsSync(file)) return 0;
  const sql = openSqlite(file);
  try {
    const table = await sql.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'filevora_folders'`,
    );
    if (!table) return 0;
    const row = await sql.get<{ count: number }>(
      'SELECT COUNT(*) AS count FROM filevora_folders',
    );
    return Number(row?.count ?? 0);
  } finally {
    await sql.close();
  }
}

async function folderRow(dir: string, id: string) {
  const sql = openSqlite(path.join(dir, 'meta.sqlite'));
  try {
    return await sql.get<{ parent_id: string | null; name: string }>(
      'SELECT parent_id, name FROM filevora_folders WHERE id = ?',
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

test('file display names use the folder name rules', () => {
  assert.equal(assertFileDisplayName('  report.pdf  '), 'report.pdf');
  assert.equal(assertFileDisplayName('a.b'), 'a.b');
  assert.equal(assertFileDisplayName('a'.repeat(255)).length, 255);
  for (const name of [
    '.',
    '..',
    'a/b',
    'a\\b',
    '',
    '   ',
    'a'.repeat(256),
    'a\u0000b',
    '\u007F',
  ]) {
    assert.throws(
      () => assertFileDisplayName(name),
      (error: unknown) => {
        assert.ok(isFileSdkError(error));
        assert.equal(error.code, 'FILE_NAME_INVALID');
        return true;
      },
    );
  }
});

test('folder lifecycle names are not webhook events', () => {
  const names = WEBHOOK_EVENT_NAMES as readonly string[];
  assert.equal(names.includes('folder.created'), false);
  assert.equal(names.includes('folder.renamed'), false);
  assert.equal(names.includes('folder.moved'), false);
});

test('folders off creates nothing', async () => {
  await withFolders(false, async (files, dir) => {
    let authorized = false;
    await rejectsCode(
      () =>
        files.createFolder(
          { name: 'Docs' },
          {
            ...ctx,
            authorize: async () => {
              authorized = true;
              return true;
            },
          },
        ),
      'FOLDERS_DISABLED',
    );
    assert.equal(authorized, false);
    await rejectsCode(
      () => files.listFolders({ parent: 'root' }, ctx),
      'FOLDERS_DISABLED',
    );
    await rejectsCode(
      () => files.renameFolder('fld_missing', { name: 'X' }, ctx),
      'FOLDERS_DISABLED',
    );
    await rejectsCode(
      () => files.moveFolder('fld_missing', { parentId: null }, ctx),
      'FOLDERS_DISABLED',
    );
    assert.equal(existsSync(path.join(dir, 'meta.sqlite')), false);
    assert.equal(await folderCount(dir), 0);
  });
});

test('authorize false writes no folder', async () => {
  await withFolders(true, async (files) => {
    const seen: string[] = [];
    const deny = {
      ...ctx,
      authorize: async (input: { operation: string }) => {
        seen.push(input.operation);
        return false;
      },
    };
    await rejectsCode(
      () => files.createFolder({ name: 'Nope' }, deny),
      'FORBIDDEN',
    );
    await rejectsCode(
      () => files.listFolders({ parent: 'root' }, deny),
      'FORBIDDEN',
    );
    await rejectsCode(
      () => files.renameFolder('fld_missing', { name: 'Nope' }, deny),
      'FORBIDDEN',
    );
    await rejectsCode(
      () => files.moveFolder('fld_missing', { parentId: null }, deny),
      'FORBIDDEN',
    );
    assert.deepEqual(seen, [
      'folder.create',
      'folder.list',
      'folder.rename',
      'folder.move',
    ]);
    const page = await files.listFolders({ parent: 'root' }, ctx);
    assert.deepEqual(page.items, []);
  });
});

test('sibling folder names are unique per parent', async () => {
  await withFolders(true, async (files, dir) => {
    const docs = await files.createFolder({ name: 'Docs' }, ctx);
    assert.equal(docs.parentId, null);
    await rejectsCode(
      () => files.createFolder({ name: 'Docs' }, ctx),
      'FOLDER_NAME_TAKEN',
    );
    const other = await files.createFolder({ name: 'Other' }, ctx);
    const nested = await files.createFolder(
      { name: 'Docs', parentId: other.id },
      ctx,
    );
    assert.equal(nested.name, 'Docs');
    assert.equal(nested.parentId, other.id);

    const roots = await files.listFolders({ parent: 'root' }, ctx);
    assert.deepEqual(
      roots.items.map((item) => item.name),
      ['Docs', 'Other'],
    );
    const children = await files.listFolders({ parent: other.id }, ctx);
    assert.equal(children.items.length, 1);
    assert.equal(children.items[0]?.id, nested.id);

    await rejectsCode(
      () => files.moveFolder(docs.id, { parentId: other.id }, ctx),
      'FOLDER_NAME_TAKEN',
    );
    assert.equal((await folderRow(dir, docs.id))?.parent_id, null);
    await rejectsCode(
      () => files.renameFolder(docs.id, { name: 'Other' }, ctx),
      'FOLDER_NAME_TAKEN',
    );
    assert.equal((await folderRow(dir, docs.id))?.name, 'Docs');
    assert.equal((await folderRow(dir, docs.id))?.parent_id, null);
    const sameName = await files.renameFolder(docs.id, { name: 'Docs' }, ctx);
    assert.equal(sameName.name, 'Docs');
    assert.equal(sameName.parentId, null);

    const first = await files.listFolders({ parent: 'root', limit: 1 }, ctx);
    assert.equal(first.items[0]?.name, 'Docs');
    assert.ok(first.nextCursor);
    const second = await files.listFolders(
      { parent: 'root', limit: 1, cursor: first.nextCursor ?? undefined },
      ctx,
    );
    assert.equal(second.items[0]?.name, 'Other');
    assert.equal(second.nextCursor, null);
    await rejectsCode(
      () =>
        files.listFolders(
          { parent: other.id, limit: 1, cursor: first.nextCursor ?? undefined },
          ctx,
        ),
      'LIST_QUERY_INVALID',
    );
    await rejectsCode(
      () => files.listFolders({ parent: 'root', limit: 101 }, ctx),
      'LIST_QUERY_INVALID',
    );
    await rejectsCode(
      () => files.listFolders({ parent: 'nope' }, ctx),
      'LIST_QUERY_INVALID',
    );
    await rejectsCode(
      () => files.listFolders({ parent: 'fld_not_in_this_tenant' }, ctx),
      'FOLDER_NOT_FOUND',
    );

    const created = await eventsOf(dir, 'folder.created');
    assert.ok(created.length >= 3);
    for (const event of created) {
      assert.equal(event.file_id, null);
      const payload = JSON.parse(event.payload_json) as {
        event?: string;
        folderId?: string;
      };
      assert.equal(payload.event, 'folder.created');
      assert.equal(typeof payload.folderId, 'string');
      assert.equal('fileId' in payload, false);
    }
    const rootEvent = created.find((event) => {
      const payload = JSON.parse(event.payload_json) as { folderId?: string };
      return payload.folderId === docs.id;
    });
    assert.ok(rootEvent);
    const rootPayload = JSON.parse(rootEvent.payload_json) as {
      parentId?: string | null;
    };
    assert.equal(rootPayload.parentId, null);
  });
});

test('a parent in another tenant or a file id is not a folder', async () => {
  await withFolders(true, async (files) => {
    const foreign = await files.createFolder({ name: 'Foreign' }, ctx);
    const local = await files.createFolder({ name: 'Local' }, otherCtx);
    await rejectsCode(
      () =>
        files.createFolder({ name: 'Child', parentId: foreign.id }, otherCtx),
      'FOLDER_NOT_FOUND',
    );
    await rejectsCode(
      () => files.moveFolder(local.id, { parentId: foreign.id }, otherCtx),
      'FOLDER_NOT_FOUND',
    );
    await rejectsCode(
      () => files.listFolders({ parent: foreign.id }, otherCtx),
      'FOLDER_NOT_FOUND',
    );
    const still = await files.listFolders({ parent: 'root' }, otherCtx);
    assert.equal(still.items.length, 1);
    assert.equal(still.items[0]?.parentId, null);

    const file = await files.createTextFile(
      { text: 'hello', name: 'note.txt' },
      ctx,
    );
    await rejectsCode(
      () => files.createFolder({ name: 'UnderFile', parentId: file.id }, ctx),
      'FOLDER_NOT_FOUND',
    );
    await rejectsCode(
      () => files.listFolders({ parent: file.id }, ctx),
      'LIST_QUERY_INVALID',
    );
  });
});

test('move under self or a descendant is a cycle', async () => {
  await withFolders(true, async (files, dir) => {
    const root = await files.createFolder({ name: 'Root' }, ctx);
    const child = await files.createFolder(
      { name: 'Child', parentId: root.id },
      ctx,
    );
    const grand = await files.createFolder(
      { name: 'Grand', parentId: child.id },
      ctx,
    );
    await rejectsCode(
      () => files.moveFolder(child.id, { parentId: child.id }, ctx),
      'FOLDER_CYCLE',
    );
    await rejectsCode(
      () => files.moveFolder(root.id, { parentId: grand.id }, ctx),
      'FOLDER_CYCLE',
    );
    await rejectsCode(
      () => files.moveFolder(child.id, { parentId: grand.id }, ctx),
      'FOLDER_CYCLE',
    );
    assert.equal((await folderRow(dir, root.id))?.parent_id, null);
    assert.equal((await folderRow(dir, child.id))?.parent_id, root.id);
    assert.equal((await folderRow(dir, grand.id))?.parent_id, child.id);
  });
});

test('the 32nd nested folder succeeds and the 33rd is too deep', async () => {
  await withFolders(true, async (files, dir) => {
    const ids: string[] = [];
    let parentId: string | null = null;
    for (let depth = 1; depth <= 32; depth += 1) {
      const folder = await files.createFolder(
        {
          name: `d${depth}`,
          ...(parentId ? { parentId } : {}),
        },
        ctx,
      );
      ids.push(folder.id);
      parentId = folder.id;
    }
    assert.equal(ids.length, 32);
    const parentOfLast = ids[30];
    const last = ids[31];
    assert.ok(parentOfLast && last);
    const held = await files.listFolders({ parent: parentOfLast }, ctx);
    assert.equal(held.items.length, 1);
    assert.equal(held.items[0]?.id, last);
    await rejectsCode(
      () => files.createFolder({ name: 'd33', parentId: last }, ctx),
      'FOLDER_TOO_DEEP',
    );
    const noChild = await files.listFolders({ parent: last }, ctx);
    assert.deepEqual(noChild.items, []);

    const branch = await files.createFolder({ name: 'branch' }, ctx);
    const leaf = await files.createFolder(
      { name: 'leaf', parentId: branch.id },
      ctx,
    );
    await rejectsCode(
      () => files.moveFolder(branch.id, { parentId: parentOfLast }, ctx),
      'FOLDER_TOO_DEEP',
    );
    assert.equal((await folderRow(dir, branch.id))?.parent_id, null);
    assert.equal((await folderRow(dir, leaf.id))?.parent_id, branch.id);
    const moved = await files.moveFolder(
      leaf.id,
      { parentId: parentOfLast },
      ctx,
    );
    assert.equal(moved.parentId, parentOfLast);
    const left = await files.listFolders({ parent: branch.id }, ctx);
    assert.deepEqual(left.items, []);

    const movedEvents = await eventsOf(dir, 'folder.moved');
    const leafEvent = movedEvents.find((event) => {
      const payload = JSON.parse(event.payload_json) as { folderId?: string };
      return payload.folderId === leaf.id;
    });
    assert.ok(leafEvent);
    assert.equal(leafEvent.file_id, null);
    const payload = JSON.parse(leafEvent.payload_json) as {
      parentId?: string;
      folderId?: string;
    };
    assert.equal(payload.folderId, leaf.id);
    assert.equal(payload.parentId, parentOfLast);
  });
});

test('invalid folder names are rejected', async () => {
  await withFolders(true, async (files) => {
    for (const name of [
      '.',
      '..',
      '/',
      '\\',
      'a/b',
      'a\\b',
      '',
      '   ',
      'a'.repeat(256),
      'a\nb',
      'a\u0000b',
      'a\u007Fb',
    ]) {
      await rejectsCode(
        () => files.createFolder({ name }, ctx),
        'FOLDER_NAME_INVALID',
      );
    }
    const dotted = await files.createFolder({ name: 'report.pdf' }, ctx);
    assert.equal(dotted.name, 'report.pdf');
    const max = await files.createFolder({ name: 'a'.repeat(255) }, ctx);
    assert.equal(max.name.length, 255);
    const trimmed = await files.createFolder({ name: '  Notes  ' }, ctx);
    assert.equal(trimmed.name, 'Notes');
    await rejectsCode(
      () => files.renameFolder(dotted.id, { name: '..' }, ctx),
      'FOLDER_NAME_INVALID',
    );
    const still = await files.listFolders({ parent: 'root' }, ctx);
    assert.equal(
      still.items.find((item) => item.id === dotted.id)?.name,
      'report.pdf',
    );
  });
});

test('rename does not change a child parent id', async () => {
  await withFolders(true, async (files, dir) => {
    const parent = await files.createFolder({ name: 'Parent' }, ctx);
    const child = await files.createFolder(
      { name: 'Child', parentId: parent.id },
      ctx,
    );
    const renamed = await files.renameFolder(
      parent.id,
      { name: 'Renamed' },
      ctx,
    );
    assert.equal(renamed.id, parent.id);
    assert.equal(renamed.name, 'Renamed');
    assert.equal(renamed.parentId, null);
    const kids = await files.listFolders({ parent: parent.id }, ctx);
    assert.equal(kids.items.length, 1);
    assert.equal(kids.items[0]?.id, child.id);
    assert.equal(kids.items[0]?.parentId, parent.id);
    assert.equal((await folderRow(dir, child.id))?.parent_id, parent.id);
    assert.equal((await folderRow(dir, parent.id))?.name, 'Renamed');
    assert.equal((await folderRow(dir, parent.id))?.parent_id, null);

    const renamedEvents = await eventsOf(dir, 'folder.renamed');
    assert.equal(renamedEvents.length, 1);
    assert.equal(renamedEvents[0]?.file_id, null);
    const payload = JSON.parse(
      renamedEvents[0]?.payload_json ?? '{}',
    ) as Record<string, unknown>;
    assert.equal(payload.event, 'folder.renamed');
    assert.equal(payload.folderId, parent.id);
    assert.equal('name' in payload, false);
    assert.equal('fileId' in payload, false);
    assert.equal('parentId' in payload, false);
  });
});

test('moving a wide folder keeps each child parent id', async () => {
  await withFolders(true, async (files, dir) => {
    const dest = await files.createFolder({ name: 'Dest' }, ctx);
    const bush = await files.createFolder({ name: 'Bush' }, ctx);
    const childIds: string[] = [];
    for (let index = 0; index < 33; index += 1) {
      const child = await files.createFolder(
        {
          name: `c${String(index).padStart(2, '0')}`,
          parentId: bush.id,
        },
        ctx,
      );
      childIds.push(child.id);
    }
    const moved = await files.moveFolder(bush.id, { parentId: dest.id }, ctx);
    assert.equal(moved.id, bush.id);
    assert.equal(moved.parentId, dest.id);
    const children = await files.listFolders(
      { parent: bush.id, limit: 100 },
      ctx,
    );
    assert.equal(children.nextCursor, null);
    assert.equal(children.items.length, childIds.length);
    assert.deepEqual(
      children.items.map((item) => item.id),
      childIds,
    );
    for (const item of children.items) {
      assert.equal(item.parentId, bush.id);
    }
    const firstChild = childIds[0];
    assert.ok(firstChild);
    assert.equal((await folderRow(dir, firstChild))?.parent_id, bush.id);
    assert.equal((await folderRow(dir, bush.id))?.parent_id, dest.id);
    const atDest = await files.listFolders({ parent: dest.id }, ctx);
    assert.deepEqual(
      atDest.items.map((item) => item.id),
      [bush.id],
    );
  });
});
