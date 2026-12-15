/**
 * 1.10.0 file rename and list parent (ADR 0042 step 04).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isFileSdkError } from '../dist/errors/error.js';
import { openSqlite } from '../dist/metadata/sqlite.js';
import type { Files } from '../dist/server/index.js';
import {
  encodeListCursor,
  encodeParentListCursor,
  parseListQuery,
  parseListSearchParams,
  storedFilterWhere,
  storedListSql,
} from '../dist/server/list-query.js';
import { WEBHOOK_EVENT_NAMES } from '../dist/webhooks/deliver.js';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './trash-helpers.ts';

const ctx = { principal: { id: 'user-a', tenantId: 'tenant-a' } };
const otherCtx = { principal: { id: 'user-b', tenantId: 'tenant-b' } };

const foldersOff = { descriptions: { apiKey: '' } };
const foldersOn = {
  descriptions: { apiKey: '' },
  defaults: { folders: true as const },
};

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

function throwsCode(run: () => unknown, code: string) {
  assert.throws(run, (error: unknown) => {
    assert.ok(isFileSdkError(error));
    assert.equal(error.code, code);
    return true;
  });
}

async function withFolders(
  folders: boolean,
  run: (files: Files, dir: string) => Promise<void>,
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-fld-list-'));
  const stack = await startLocalStack(dir, { defaults: { folders } });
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
      display_name: string;
      original_name: string;
      original_object_key: string | null;
      updated_at: string;
    }>(
      `SELECT parent_id, display_name, original_name, original_object_key, updated_at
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

test('parent is opt-in on the list SQL and bound into the cursor', () => {
  const absent = parseListSearchParams(new URLSearchParams('limit=20'));
  assert.equal(absent.parent, undefined);
  const blank = parseListSearchParams(new URLSearchParams('parent='));
  assert.equal(blank.parent, undefined);
  const fromQuery = parseListSearchParams(
    new URLSearchParams('parent=root&sort=filename&order=asc'),
  );
  assert.equal(fromQuery.parent, 'root');

  const unfiltered = parseListQuery({}, foldersOn);
  assert.equal(unfiltered.parent, undefined);
  const unfilteredSql = storedListSql(unfiltered, 'tenant-a').sql;
  assert.equal(unfilteredSql.includes('parent_id'), false);
  assert.match(unfilteredSql, /trashed_at IS NULL/);
  const trashedRoot = storedListSql(
    parseListQuery({ parent: 'root', trashed: 'only' }, foldersOn),
    'tenant-a',
  );
  assert.match(trashedRoot.sql, /parent_id IS NULL/);
  assert.match(trashedRoot.sql, /trashed_at IS NOT NULL/);

  throwsCode(
    () => parseListQuery({ parent: 'root' }, foldersOff),
    'LIST_QUERY_INVALID',
  );

  const rooted = parseListQuery(
    { parent: 'root', sort: 'filename', order: 'asc' },
    foldersOn,
  );
  const listed = storedListSql(rooted, 'tenant-a');
  assert.match(listed.sql, /parent_id IS NULL/);
  assert.match(listed.sql, /ORDER BY original_name ASC, id ASC/);
  assert.equal(listed.sql.includes('display_name'), false);
  const searchWhere = storedFilterWhere(rooted, 'tenant-a').where.join(' ');
  assert.equal(searchWhere.includes('parent_id'), false);

  const v1 = encodeListCursor('2026-01-01T00:00:00.000Z', 'file_a');
  assert.equal(parseListQuery({ cursor: v1 }, foldersOn).cursor?.id, 'file_a');
  throwsCode(
    () => parseListQuery({ cursor: v1, parent: 'root' }, foldersOn),
    'LIST_QUERY_INVALID',
  );
  const v2 = encodeParentListCursor(
    'root',
    '2026-01-01T00:00:00.000Z',
    'file_a',
  );
  assert.equal(
    parseListQuery({ cursor: v2, parent: 'root' }, foldersOn).cursor?.id,
    'file_a',
  );
  throwsCode(
    () => parseListQuery({ cursor: v2, parent: 'fld_other' }, foldersOn),
    'LIST_QUERY_INVALID',
  );
  throwsCode(
    () => parseListQuery({ cursor: v2 }, foldersOn),
    'LIST_QUERY_INVALID',
  );
  throwsCode(
    () => parseListQuery({ parent: 'file_abc' }, foldersOn),
    'FOLDER_NOT_FOUND',
  );
  throwsCode(
    () => parseListQuery({ parent: '/' }, foldersOn),
    'LIST_QUERY_INVALID',
  );
  throwsCode(
    () => parseListQuery({ parent: '..' }, foldersOn),
    'LIST_QUERY_INVALID',
  );
});

test('folders off: renameFile updates display_name only', async () => {
  await withFolders(false, async (files, dir) => {
    const uploaded = await uploadPng(files, ctx.principal, {
      filename: 'notes.txt',
    });
    const before = await assetRow(dir, uploaded.id);
    assert.ok(before?.original_object_key);
    const variants = (await files.get(uploaded.id, ctx)).variants.map(
      (variant) => variant.id,
    );
    const renamed = await files.renameFile(
      uploaded.id,
      { name: 'report.pdf' },
      ctx,
    );
    assert.equal(renamed.displayName, 'report.pdf');
    assert.equal(renamed.originalName, 'notes.txt');
    assert.equal(renamed.parentId, null);
    const after = await assetRow(dir, uploaded.id);
    assert.equal(after?.display_name, 'report.pdf');
    assert.equal(after?.original_name, before?.original_name);
    assert.equal(after?.original_object_key, before?.original_object_key);
    assert.equal(after?.parent_id, null);
    assert.deepEqual(
      (await files.get(uploaded.id, ctx)).variants.map((variant) => variant.id),
      variants,
    );

    const listed = await files.list({}, ctx);
    assert.ok(listed.items.some((item) => item.id === uploaded.id));
    assert.equal(
      listed.items.find((item) => item.id === uploaded.id)?.displayName,
      'report.pdf',
    );
    await rejectsCode(
      () => files.list({ parent: 'root' }, ctx),
      'LIST_QUERY_INVALID',
    );
    const still = await files.list({ parent: '' }, ctx);
    assert.ok(still.items.some((item) => item.id === uploaded.id));

    const events = await eventsOf(dir, 'file.renamed');
    assert.equal(events.length, 1);
    assert.equal(events[0]?.file_id, uploaded.id);
    const payload = JSON.parse(events[0]?.payload_json ?? '{}') as {
      fileId?: string;
      parentId?: string;
      displayName?: string;
      name?: string;
    };
    assert.equal(payload.fileId, uploaded.id);
    assert.equal('parentId' in payload, false);
    assert.equal('displayName' in payload, false);
    assert.equal('name' in payload, false);
    assert.equal(
      (WEBHOOK_EVENT_NAMES as readonly string[]).includes('file.renamed'),
      false,
    );

    const unchanged = await assetRow(dir, uploaded.id);
    for (const name of ['..', '/', '', 'a'.repeat(256), '.', 'a\\b', 'a\nb']) {
      await rejectsCode(
        () => files.renameFile(uploaded.id, { name }, ctx),
        'FILE_NAME_INVALID',
      );
    }
    const kept = await assetRow(dir, uploaded.id);
    assert.equal(kept?.display_name, unchanged?.display_name);
    assert.equal(kept?.original_name, unchanged?.original_name);
    assert.equal(kept?.original_object_key, unchanged?.original_object_key);
    assert.equal(kept?.updated_at, unchanged?.updated_at);
    assert.equal(kept?.parent_id, unchanged?.parent_id);
    assert.equal((await eventsOf(dir, 'file.renamed')).length, 1);

    const edge = await files.renameFile(
      uploaded.id,
      { name: 'a'.repeat(255) },
      ctx,
    );
    assert.equal(edge.displayName, 'a'.repeat(255));
    assert.equal(edge.originalName, 'notes.txt');
  });
});

test('folders on: list parent, rename, and a shared display name', async () => {
  await withFolders(true, async (files, dir) => {
    const docs = await files.createFolder({ name: 'Docs' }, ctx);
    const nested = await files.createFolder(
      { name: 'Nested', parentId: docs.id },
      ctx,
    );
    const empty = await files.createFolder({ name: 'Empty' }, ctx);
    const uploaded = await uploadPng(files, ctx.principal, {
      filename: 'notes.txt',
    });
    const moved = await files.moveFile(
      uploaded.id,
      { parentId: nested.id },
      ctx,
    );
    assert.equal(moved.parentId, nested.id);
    const renamedFolder = await files.renameFolder(
      nested.id,
      { name: 'Renamed' },
      ctx,
    );
    assert.equal(renamedFolder.name, 'Renamed');

    const byId = await files.get(uploaded.id, ctx);
    assert.equal(byId.parentId, nested.id);
    assert.equal(byId.displayName, 'notes.txt');
    assert.equal(byId.originalName, 'notes.txt');
    const many = await files.getMany([uploaded.id], ctx);
    assert.equal(many[0]?.parentId, nested.id);
    assert.equal(many[0]?.displayName, 'notes.txt');

    const all = await files.list({}, ctx);
    const fromAll = all.items.find((item) => item.id === uploaded.id);
    assert.ok(fromAll);
    assert.equal(fromAll.parentId, nested.id);
    assert.equal(fromAll.displayName, 'notes.txt');

    const inFolder = await files.list({ parent: nested.id }, ctx);
    assert.deepEqual(
      inFolder.items.map((item) => item.id),
      [uploaded.id],
    );
    assert.equal(inFolder.items[0]?.parentId, nested.id);
    const emptyPage = await files.list({ parent: empty.id }, ctx);
    assert.deepEqual(emptyPage.items, []);
    assert.equal(emptyPage.nextCursor, null);
    const atRoot = await files.list({ parent: 'root' }, ctx);
    assert.equal(
      atRoot.items.some((item) => item.id === uploaded.id),
      false,
    );

    await rejectsCode(() => files.get(docs.id, ctx), 'FILE_NOT_FOUND');
    await rejectsCode(
      () => files.list({ parent: uploaded.id }, ctx),
      'FOLDER_NOT_FOUND',
    );
    await rejectsCode(
      () => files.list({ parent: 'fld_not_in_this_tenant' }, ctx),
      'FOLDER_NOT_FOUND',
    );
    const foreign = await files.createFolder({ name: 'Foreign' }, otherCtx);
    await rejectsCode(
      () => files.list({ parent: foreign.id }, ctx),
      'FOLDER_NOT_FOUND',
    );
    await rejectsCode(
      () => files.list({ parent: '/' }, ctx),
      'LIST_QUERY_INVALID',
    );
    await rejectsCode(
      () => files.list({ parent: '..' }, ctx),
      'LIST_QUERY_INVALID',
    );

    const rootA = await files.createTextFile({ text: 'a', name: 'a.txt' }, ctx);
    const rootB = await files.createTextFile({ text: 'b', name: 'b.txt' }, ctx);
    const first = await files.list({ parent: 'root', limit: 1 }, ctx);
    assert.equal(first.items.length, 1);
    assert.ok(first.nextCursor);
    const replayed = await files.list(
      { parent: 'root', limit: 1, cursor: first.nextCursor ?? undefined },
      ctx,
    );
    assert.equal(replayed.items.length, 1);
    assert.notEqual(replayed.items[0]?.id, first.items[0]?.id);
    await rejectsCode(
      () =>
        files.list(
          {
            parent: docs.id,
            limit: 1,
            cursor: first.nextCursor ?? undefined,
          },
          ctx,
        ),
      'LIST_QUERY_INVALID',
    );
    const unfiltered = await files.list({ limit: 1 }, ctx);
    assert.ok(unfiltered.nextCursor);
    await rejectsCode(
      () =>
        files.list(
          {
            parent: 'root',
            cursor: unfiltered.nextCursor ?? undefined,
          },
          ctx,
        ),
      'LIST_QUERY_INVALID',
    );
    await rejectsCode(
      () => files.list({ cursor: first.nextCursor ?? undefined }, ctx),
      'LIST_QUERY_INVALID',
    );

    const sharedA = await files.createTextFile(
      { text: 'one', name: 'left.txt', parentId: docs.id },
      ctx,
    );
    const sharedB = await files.createTextFile(
      { text: 'two', name: 'right.txt', parentId: docs.id },
      ctx,
    );
    const left = await files.renameFile(
      sharedA.id,
      { name: 'shared.pdf' },
      ctx,
    );
    const right = await files.renameFile(
      sharedB.id,
      { name: 'shared.pdf' },
      ctx,
    );
    assert.equal(left.displayName, 'shared.pdf');
    assert.equal(right.displayName, 'shared.pdf');
    assert.equal(left.originalName, 'left.txt');
    assert.equal(right.originalName, 'right.txt');
    assert.equal(left.parentId, docs.id);
    assert.equal(right.parentId, docs.id);
    const siblings = await files.list({ parent: docs.id }, ctx);
    const names = siblings.items
      .filter((item) => item.id === sharedA.id || item.id === sharedB.id)
      .map((item) => item.displayName);
    assert.deepEqual(names, ['shared.pdf', 'shared.pdf']);

    await files.renameFile(rootA.id, { name: 'zzz.txt' }, ctx);
    await files.renameFile(rootB.id, { name: 'aaa.txt' }, ctx);
    const byFilename = await files.list(
      { parent: 'root', sort: 'filename', order: 'asc' },
      ctx,
    );
    const rootIds = byFilename.items
      .filter((item) => item.id === rootA.id || item.id === rootB.id)
      .map((item) => item.id);
    assert.deepEqual(rootIds, [rootA.id, rootB.id]);

    const stored = await assetRow(dir, uploaded.id);
    assert.equal(stored?.parent_id, nested.id);
    assert.equal(stored?.display_name, 'notes.txt');
    assert.equal(stored?.original_name, 'notes.txt');
  });
});

test('renameFile authorizes file.rename and does not write when denied', async () => {
  await withFolders(false, async (files, dir) => {
    const uploaded = await uploadPng(files, ctx.principal, {
      filename: 'notes.txt',
    });
    const before = await assetRow(dir, uploaded.id);
    const seen: string[] = [];
    const deny = {
      ...ctx,
      authorize: async (input: { operation: string }) => {
        seen.push(input.operation);
        return false;
      },
    };
    await rejectsCode(
      () => files.renameFile(uploaded.id, { name: 'report.pdf' }, deny),
      'FORBIDDEN',
    );
    assert.deepEqual(seen, ['file.rename']);
    const after = await assetRow(dir, uploaded.id);
    assert.equal(after?.display_name, before?.display_name);
    assert.equal(after?.updated_at, before?.updated_at);
    assert.equal((await eventsOf(dir, 'file.renamed')).length, 0);
  });
});
