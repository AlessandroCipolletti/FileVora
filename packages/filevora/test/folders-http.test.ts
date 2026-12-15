/**
 * 1.10.0 folder HTTP routes and upload client (ADR 0042 step 07).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createUploadClient } from '../dist/client/upload-client.js';
import { createFilesHandler } from '../dist/http/index.js';
import { HTTP_ROUTES, matchRoute } from '../dist/http/route-table.js';
import { openSqlite } from '../dist/metadata/sqlite.js';
import type { Files } from '../dist/server/index.js';
import type { FileOperation } from '../dist/types/index.js';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './trash-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };

async function withFolders(
  folders: boolean,
  run: (files: Files, dir: string) => Promise<void>,
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-fld-http-'));
  const stack = await startLocalStack(dir, { defaults: { folders } });
  try {
    await stack.files.migrate();
    await run(stack.files, dir);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
}

function handlerFor(
  files: Files,
  authorize: (operation: FileOperation) => boolean | Promise<boolean>,
) {
  return createFilesHandler({
    files,
    async authenticate() {
      return principal;
    },
    async authorize(input) {
      return authorize(input.operation);
    },
    async policy() {
      return {};
    },
  });
}

async function tableCount(dir: string, table: string): Promise<number> {
  const sql = openSqlite(path.join(dir, 'meta.sqlite'));
  try {
    const row = await sql.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM ${table}`,
    );
    return Number(row?.count ?? 0);
  } finally {
    await sql.close();
  }
}

async function call(
  handler: (request: Request) => Promise<Response>,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await handler(
    new Request(`http://app.local${urlPath}`, {
      method,
      ...(body !== undefined
        ? {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }
        : {}),
    }),
  );
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

test('folder routes keep contents ahead of a folder id', () => {
  const contents = HTTP_ROUTES.findIndex(
    (route) => route.method === 'GET' && route.path === '/folders/contents',
  );
  assert.ok(contents >= 0);
  for (const route of HTTP_ROUTES) {
    if (route.method === 'GET' && route.path === '/folders/:folderId') {
      assert.ok(contents < HTTP_ROUTES.indexOf(route));
    }
  }
  const listed = matchRoute('GET', '/folders/contents');
  assert.equal(listed?.name, 'folder-contents');
  assert.equal(listed?.operation, 'folder.contents');
  assert.equal(listed?.folderId, undefined);
  const renamed = matchRoute('PATCH', '/folders/fld_abc');
  assert.equal(renamed?.name, 'rename-folder');
  assert.equal(renamed?.folderId, 'fld_abc');
  const moved = matchRoute('PATCH', '/folders/fld_abc/parent');
  assert.equal(moved?.name, 'move-folder');
  assert.equal(moved?.folderId, 'fld_abc');
  const fileName = matchRoute('PATCH', '/files/file_abc/name');
  assert.equal(fileName?.name, 'rename-file');
  assert.equal(fileName?.operation, 'file.rename');
  assert.equal(fileName?.fileId, 'file_abc');
  const fileParent = matchRoute('PATCH', '/files/file_abc/parent');
  assert.equal(fileParent?.operation, 'file.move');
  assert.equal(fileParent?.fileId, 'file_abc');
});

test('folder routes are disabled and file rename still works', async () => {
  await withFolders(false, async (files, dir) => {
    const handler = handlerFor(files, () => true);
    const assets = await tableCount(dir, 'filevora_assets');
    const folders = await tableCount(dir, 'filevora_folders');

    const created = await call(handler, 'POST', '/folders', {
      name: 'Docs',
      tenantId: 'other-tenant',
      ownerId: 'other-user',
    });
    assert.equal(created.status, 409);
    assert.equal(created.body.code, 'FOLDERS_DISABLED');

    const upload = await call(handler, 'POST', '/uploads', {
      filename: 'a.png',
      mimeType: 'image/png',
      bytes: 8,
      parentId: 'fld_missing',
      tenantId: 'other-tenant',
      ownerId: 'other-user',
    });
    assert.equal(upload.status, 409);
    assert.equal(upload.body.code, 'FOLDERS_DISABLED');
    assert.equal(await tableCount(dir, 'filevora_assets'), assets);
    assert.equal(await tableCount(dir, 'filevora_folders'), folders);

    const bad = await handler(
      new Request('http://app.local/folders', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      }),
    );
    assert.equal(bad.status, 500);
    const badBody = (await bad.json()) as { code?: string; message?: string };
    assert.equal(badBody.code, 'INVALID_CONFIG');
    assert.match(badBody.message ?? '', /not JSON/);

    const file = await uploadPng(files, principal, { filename: 'dot.png' });
    const listed = await call(handler, 'GET', '/files');
    assert.equal(listed.status, 200);
    const items = listed.body.items as Array<{
      id: string;
      parentId: string | null;
      displayName: string;
    }>;
    assert.equal(
      items.some((item) => item.id === file.id),
      true,
    );
    assert.equal(items.find((item) => item.id === file.id)?.parentId, null);
    const got = await call(handler, 'GET', `/files/${file.id}`);
    assert.equal(got.status, 200);
    assert.equal(got.body.id, file.id);
    assert.equal(got.body.parentId, null);
    assert.equal(got.body.originalName, 'dot.png');

    const renamed = await call(handler, 'PATCH', `/files/${file.id}/name`, {
      name: 'report.pdf',
      tenantId: 'other-tenant',
      ownerId: 'other-user',
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.displayName, 'report.pdf');
    assert.equal(renamed.body.originalName, 'dot.png');
    assert.equal(renamed.body.parentId, null);
  });
});

test('folder routes create, list, move, and authorize', async () => {
  await withFolders(true, async (files, dir) => {
    const handler = handlerFor(files, () => true);
    const created = await call(handler, 'POST', '/folders', {
      name: 'Docs',
      tenantId: 'other-tenant',
      ownerId: 'other-user',
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.tenantId, principal.tenantId);
    assert.equal(created.body.parentId, null);
    assert.equal(created.body.name, 'Docs');
    const docsId = String(created.body.id);

    const nested = await call(handler, 'POST', '/folders', {
      name: 'Nested',
      parentId: docsId,
    });
    assert.equal(nested.status, 201);
    const nestedId = String(nested.body.id);

    const root = await call(handler, 'GET', '/folders?parent=root');
    assert.equal(root.status, 200);
    const rootItems = root.body.items as Array<{ id: string; name: string }>;
    assert.deepEqual(
      rootItems.map((item) => item.id),
      [docsId],
    );

    const renamed = await call(handler, 'PATCH', `/folders/${docsId}`, {
      name: 'Papers',
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.name, 'Papers');

    const moved = await call(handler, 'PATCH', `/folders/${nestedId}/parent`, {
      parentId: null,
    });
    assert.equal(moved.status, 200);
    assert.equal(moved.body.parentId, null);
    const both = await call(handler, 'GET', '/folders?parent=root');
    const bothIds = (both.body.items as Array<{ id: string }>).map(
      (item) => item.id,
    );
    assert.deepEqual(new Set(bothIds), new Set([docsId, nestedId]));

    const back = await call(handler, 'PATCH', `/folders/${nestedId}/parent`, {
      parentId: docsId,
    });
    assert.equal(back.status, 200);
    assert.equal(back.body.parentId, docsId);

    const file = await uploadPng(files, principal, { filename: 'notes.png' });
    const movedFile = await call(handler, 'PATCH', `/files/${file.id}/parent`, {
      parentId: docsId,
      tenantId: 'other-tenant',
      ownerId: 'other-user',
    });
    assert.equal(movedFile.status, 200);
    assert.equal(movedFile.body.parentId, docsId);
    assert.equal(movedFile.body.displayName, 'notes.png');

    const contents = await call(
      handler,
      'GET',
      '/folders/contents?parent=root',
    );
    assert.equal(contents.status, 200);
    assert.equal(contents.body.parentId, null);
    assert.deepEqual(contents.body.path, []);
    const contentItems = contents.body.items as Array<{
      kind: string;
      id: string;
    }>;
    assert.deepEqual(
      contentItems.map((item) => item.id),
      [docsId],
    );
    assert.equal(contentItems[0]?.kind, 'folder');

    const inside = await call(
      handler,
      'GET',
      `/folders/contents?parent=${encodeURIComponent(docsId)}`,
    );
    assert.equal(inside.status, 200);
    const insideItems = inside.body.items as Array<{
      kind: string;
      id: string;
    }>;
    assert.deepEqual(
      insideItems.map((item) => `${item.kind}:${item.id}`),
      [`folder:${nestedId}`, `file:${file.id}`],
    );

    const client = createUploadClient({
      endpoint: 'http://app.local',
      fetch: async (url, init) => handler(new Request(String(url), init)),
    });
    const viaClient = await client.listFolderContents({
      parent: 'root',
      page: 1,
      limit: 50,
    });
    assert.equal(viaClient.parentId, null);
    assert.equal(viaClient.page, 1);
    assert.equal(viaClient.limit, 50);
    assert.equal(viaClient.total, 1);
    assert.equal(viaClient.items[0]?.id, docsId);

    const trashed = await call(handler, 'POST', `/folders/${nestedId}/trash`);
    assert.equal(trashed.status, 200);
    assert.equal(typeof trashed.body.trashedAt, 'string');
    const hidden = await call(
      handler,
      'GET',
      `/folders/contents?parent=${encodeURIComponent(docsId)}`,
    );
    const hiddenIds = (hidden.body.items as Array<{ id: string }>).map(
      (item) => item.id,
    );
    assert.deepEqual(hiddenIds, [file.id]);
    const restored = await call(
      handler,
      'POST',
      `/folders/${nestedId}/restore`,
    );
    assert.equal(restored.status, 200);
    assert.equal(restored.body.trashedAt, null);

    const removed = await call(handler, 'DELETE', `/folders/${docsId}`);
    assert.equal(removed.status, 200);
    assert.equal(removed.body.id, docsId);
    assert.equal(removed.body.reattachedFiles, 1);
    assert.equal(removed.body.reattachedFolders, 1);
    const after = await call(handler, 'GET', `/files/${file.id}`);
    assert.equal(after.body.parentId, null);

    const before = await tableCount(dir, 'filevora_folders');
    const denied = handlerFor(files, (operation) =>
      (
        [
          'file.read',
          'file.list',
          'file.rename',
          'file.move',
          'folder.list',
          'folder.contents',
        ] as FileOperation[]
      ).includes(operation),
    );
    const forbidden = await call(denied, 'POST', '/folders', {
      name: 'Blocked',
    });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body.code, 'FORBIDDEN');
    assert.equal(await tableCount(dir, 'filevora_folders'), before);

    const allowed = await call(handler, 'POST', '/folders', {
      name: 'Allowed',
    });
    assert.equal(allowed.status, 201);
    assert.equal(allowed.body.name, 'Allowed');
  });
});

test('upload client folder methods call the new paths', async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const client = createUploadClient({
    endpoint: 'http://app.local',
    fetch: async (url, init) => {
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      });
      return new Response(
        JSON.stringify({
          id: 'fld_x',
          items: [],
          nextCursor: null,
          parentId: null,
          path: [],
          page: 1,
          limit: 50,
          total: 0,
          reattachedFiles: 0,
          reattachedFolders: 0,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  await client.createFolder({ name: 'Docs', parentId: 'fld_parent' });
  await client.listFolders({ parent: 'root', limit: 20, trashed: 'exclude' });
  await client.renameFolder('fld_x', { name: 'Papers' });
  await client.moveFolder('fld_x', { parentId: null });
  await client.trashFolder('fld_x');
  await client.restoreFolder('fld_x');
  await client.listFolderContents({ parent: 'fld_x', page: 2, limit: 10 });
  await client.moveFile('file_x', { parentId: 'fld_x' });
  await client.renameFile('file_x', { name: 'report.pdf' });
  await client.deleteFolder('fld_x');
  assert.deepEqual(
    calls.map((item) => `${item.method} ${item.url}`),
    [
      'POST http://app.local/folders',
      'GET http://app.local/folders?parent=root&limit=20&trashed=exclude',
      'PATCH http://app.local/folders/fld_x',
      'PATCH http://app.local/folders/fld_x/parent',
      'POST http://app.local/folders/fld_x/trash',
      'POST http://app.local/folders/fld_x/restore',
      'GET http://app.local/folders/contents?parent=fld_x&page=2&limit=10',
      'PATCH http://app.local/files/file_x/parent',
      'PATCH http://app.local/files/file_x/name',
      'DELETE http://app.local/folders/fld_x',
    ],
  );
  assert.deepEqual(JSON.parse(calls[0]?.body ?? '{}'), {
    name: 'Docs',
    parentId: 'fld_parent',
  });
  assert.deepEqual(JSON.parse(calls[3]?.body ?? '{}'), { parentId: null });
});
