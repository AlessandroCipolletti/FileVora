/**
 * 1.10.0 folder contents (ADR 0042 step 06).
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isFileSdkError } from '../dist/errors/error.js';
import { DEFAULT_HLS_URL_TTL_SECONDS } from '../dist/hls/defaults.js';
import { openSqlite } from '../dist/metadata/sqlite.js';
import { verifyDeliveryToken } from '../dist/security/delivery.js';
import { hlsMasterUrl } from '../dist/security/hls-token.js';
import type { Files } from '../dist/server/index.js';
import type {
  FolderContentsFileItem,
  FolderContentsFolderItem,
} from '../dist/types/index.js';
import { startLocalStack, TEST_SIGNING_SECRETS } from './local-stack.ts';
import { uploadPng } from './trash-helpers.ts';

const ctx = { principal: { id: 'user-a', tenantId: 'tenant-a' } };
const otherCtx = { principal: { id: 'user-b', tenantId: 'tenant-b' } };

const BASE = 'http://cdn.test';
const DELIVERY_TTL = 120;
const TEXT_SENTINEL = 'body-secret-text';
const CHECKSUM_SENTINEL = 'sum-secret-original';
const KEY_SENTINEL = 'obj-key-secret-original';
const HLS_PACKAGE = 'pkg_contents';

const FILE_KEYS = [
  'bytes',
  'contentType',
  'createdAt',
  'description',
  'id',
  'kind',
  'lastAccessedAt',
  'name',
  'versions',
];
const FOLDER_KEYS = ['createdAt', 'id', 'kind', 'name', 'parentId'];
const VERSION_KEYS = ['bytes', 'expiresAt', 'mimeType', 'name', 'url'];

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
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-fld-contents-'));
  const stack = await startLocalStack(dir, {
    defaults: { folders },
    publicBaseUrl: BASE,
    delivery: { urlTtlSeconds: DELIVERY_TTL },
  });
  try {
    await run(stack.files, dir);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
}

interface AssetSnapshot {
  display_name: string;
  original_name: string;
  original_object_key: string | null;
  bytes: number;
  url_salt: string | null;
  last_accessed_at: string | null;
  updated_at: string;
  created_at: string;
  text_content: string | null;
  checksum: string | null;
  detected_mime: string | null;
  description_short: string | null;
}

async function assetRow(
  dir: string,
  id: string,
): Promise<AssetSnapshot | undefined> {
  const sql = openSqlite(path.join(dir, 'meta.sqlite'));
  try {
    return await sql.get<AssetSnapshot>(
      `SELECT display_name, original_name, original_object_key, bytes, url_salt,
              last_accessed_at, updated_at, created_at, text_content, checksum,
              detected_mime, description_short
       FROM filevora_assets WHERE id = ?`,
      [id],
    );
  } finally {
    await sql.close();
  }
}

async function seedVersions(dir: string, fileId: string): Promise<void> {
  const sql = openSqlite(path.join(dir, 'meta.sqlite'));
  try {
    await sql.run(
      `UPDATE filevora_assets
       SET description_short = ?, text_content = ?, last_accessed_at = ?, detected_mime = ?
       WHERE id = ?`,
      [
        'Short note',
        TEXT_SENTINEL,
        '2020-01-01T00:00:00.000Z',
        'image/webp',
        fileId,
      ],
    );
    await sql.run('DELETE FROM filevora_asset_versions WHERE file_id = ?', [
      fileId,
    ]);
    await sql.run(
      `INSERT INTO filevora_asset_versions
        (id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, checksum, status, created_at)
       VALUES ('ver_original', ?, 'original', 'preset', 1, ?, 'image/png', 99, ?, 'ready', ?)`,
      [fileId, KEY_SENTINEL, CHECKSUM_SENTINEL, '2020-01-02T00:00:00.000Z'],
    );
    await sql.run(
      `INSERT INTO filevora_asset_versions
        (id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, checksum, status, created_at)
       VALUES ('ver_thumb', ?, 'thumbnail', 'preset', 1, 'obj-key-thumb', 'image/jpeg', 12, 'sum-thumb', 'ready', ?)`,
      [fileId, '2020-01-02T00:00:00.000Z'],
    );
    await sql.run(
      `INSERT INTO filevora_asset_versions
        (id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, checksum, status, created_at)
       VALUES ('ver_failed', ?, 'poster', 'preset', 1, 'obj-key-failed', 'image/jpeg', 8, 'sum-failed', 'failed', ?)`,
      [fileId, '2020-01-02T00:00:00.000Z'],
    );
    await sql.run(
      `INSERT INTO filevora_asset_versions
        (id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, checksum, status, created_at, metadata_json)
       VALUES ('ver_hls', ?, 'hls', 'preset', 1, 'obj-key-hls', 'application/vnd.apple.mpegurl', 40, 'sum-hls', 'ready', ?, ?)`,
      [
        fileId,
        '2020-01-02T00:00:00.000Z',
        JSON.stringify({
          hls: {
            packageId: HLS_PACKAGE,
            segmentSeconds: 4,
            segmentFormat: 'fmp4',
            audio: 'none',
            renditions: [
              { name: '480p', width: 854, height: 480, bitrate: 800000 },
            ],
            segmentCount: 2,
            encoder: 'libx264',
          },
        }),
      ],
    );
  } finally {
    await sql.close();
  }
}

function sortedKeys(value: object): string[] {
  return Object.keys(value).sort();
}

test('folder contents lists a child folder before a file and signs derived versions', async () => {
  await withFolders(true, async (files, dir) => {
    const home = await files.createFolder({ name: 'Home' }, ctx);
    const docs = await files.createFolder(
      { name: 'Docs', parentId: home.id },
      ctx,
    );
    const zed = await files.createFolder(
      { name: 'Zed', parentId: docs.id },
      ctx,
    );
    const uploaded = await uploadPng(files, ctx.principal, {
      filename: 'dot.png',
    });
    await files.moveFile(uploaded.id, { parentId: docs.id }, ctx);
    await files.renameFile(uploaded.id, { name: 'Shown.png' }, ctx);
    const trashed = await uploadPng(files, ctx.principal, {
      filename: 'gone.png',
    });
    await files.moveFile(trashed.id, { parentId: docs.id }, ctx);
    await files.trash(trashed.id, ctx);
    const aborted = await files.createUpload(
      {
        filename: 'partial.png',
        mimeType: 'image/png',
        bytes: 8,
        parentId: docs.id,
      },
      ctx,
    );
    await files.abortUpload(aborted.id, ctx);

    await seedVersions(dir, uploaded.id);
    const before = await assetRow(dir, uploaded.id);
    assert.ok(before);
    assert.equal(before.display_name, 'Shown.png');
    assert.equal(before.original_name, 'dot.png');
    assert.ok(before.original_object_key);

    const seen: string[] = [];
    const reading = {
      principal: ctx.principal,
      authorize: async (input: { operation: string }) => {
        seen.push(input.operation);
        return input.operation === 'folder.contents';
      },
    };
    const page = await files.listFolderContents({ parent: docs.id }, reading);
    assert.deepEqual(seen, ['folder.contents']);
    assert.equal(page.parentId, docs.id);
    assert.equal(page.page, 1);
    assert.equal(page.limit, 50);
    assert.equal(page.total, 2);
    assert.deepEqual(page.path, [
      { id: home.id, name: 'Home' },
      { id: docs.id, name: 'Docs' },
    ]);
    assert.equal(page.items.length, 2);
    const folder = page.items[0] as FolderContentsFolderItem;
    const file = page.items[1] as FolderContentsFileItem;
    assert.equal(folder.kind, 'folder');
    assert.equal(file.kind, 'file');
    assert.deepEqual(sortedKeys(folder), FOLDER_KEYS);
    assert.equal(folder.id, zed.id);
    assert.equal(folder.name, 'Zed');
    assert.equal(folder.parentId, docs.id);
    assert.equal(folder.createdAt, zed.createdAt);
    assert.deepEqual(sortedKeys(file), FILE_KEYS);
    assert.equal(file.id, uploaded.id);
    assert.equal(file.name, 'Shown.png');
    assert.equal(file.bytes, before.bytes);
    assert.equal(file.contentType, 'image/webp');
    assert.equal(file.createdAt, before.created_at);
    assert.equal(file.lastAccessedAt, '2020-01-01T00:00:00.000Z');
    assert.equal(file.description, 'Short note');
    assert.equal(
      page.items.some(
        (item) => item.id === trashed.id || item.id === aborted.fileId,
      ),
      false,
    );

    assert.deepEqual(
      file.versions.map((version) => version.name),
      ['hls', 'thumbnail'],
    );
    for (const version of file.versions) {
      assert.deepEqual(sortedKeys(version), VERSION_KEYS);
    }
    const hls = file.versions[0];
    const thumb = file.versions[1];
    assert.ok(hls);
    assert.ok(thumb);
    assert.equal(thumb.mimeType, 'image/jpeg');
    assert.equal(thumb.bytes, 12);
    assert.ok(thumb.url.startsWith(`${BASE}/content/`));
    const claims = verifyDeliveryToken(
      thumb.url.slice(`${BASE}/content/`.length),
      TEST_SIGNING_SECRETS,
    );
    assert.equal(claims.fileId, uploaded.id);
    assert.equal(claims.version, 'thumbnail');
    assert.equal(claims.salt, before.url_salt);
    assert.equal(thumb.expiresAt, new Date(claims.exp * 1000).toISOString());
    assert.ok(
      Math.abs(claims.exp - (Math.floor(Date.now() / 1000) + DELIVERY_TTL)) <=
        5,
    );

    assert.equal(hls.mimeType, 'application/vnd.apple.mpegurl');
    assert.equal(hls.bytes, 40);
    assert.equal(hls.name, 'hls');
    const hlsExp = Math.floor(new Date(hls.expiresAt).getTime() / 1000);
    assert.equal(
      hls.url,
      hlsMasterUrl({
        baseUrl: BASE,
        secret: TEST_SIGNING_SECRETS[0] ?? '',
        fileId: uploaded.id,
        packageId: HLS_PACKAGE,
        salt: before.url_salt ?? '',
        visibility: 'private',
        exp: hlsExp,
      }),
    );
    assert.match(hls.url, /\/master\.m3u8$/);
    assert.equal(hls.url.includes('.ts'), false);
    assert.ok(
      Math.abs(
        hlsExp - (Math.floor(Date.now() / 1000) + DEFAULT_HLS_URL_TTL_SECONDS),
      ) <= 5,
    );
    assert.ok(hlsExp - claims.exp > 60);

    const body = JSON.stringify(page);
    assert.equal(body.includes(TEXT_SENTINEL), false);
    assert.equal(body.includes(CHECKSUM_SENTINEL), false);
    assert.equal(body.includes(KEY_SENTINEL), false);
    assert.equal(body.includes('originalName'), false);
    assert.equal(body.includes('textContent'), false);
    assert.equal(
      body.includes(before.original_object_key ?? 'missing-key'),
      false,
    );

    const afterRead = await assetRow(dir, uploaded.id);
    assert.deepEqual(afterRead, before);

    await files.renameFolder(home.id, { name: 'Archive' }, ctx);
    const renamed = await files.listFolderContents({ parent: docs.id }, ctx);
    assert.deepEqual(renamed.path, [
      { id: home.id, name: 'Archive' },
      { id: docs.id, name: 'Docs' },
    ]);
    const afterRename = await assetRow(dir, uploaded.id);
    assert.deepEqual(afterRename, before);

    const root = await files.listFolderContents({}, ctx);
    assert.equal(root.parentId, null);
    assert.deepEqual(root.path, []);
    const rooted = await files.listFolderContents({ parent: 'root' }, ctx);
    assert.equal(rooted.parentId, null);
    assert.deepEqual(rooted.path, []);

    await rejectsCode(
      () => files.listFolderContents({ parent: docs.id }, otherCtx),
      'FOLDER_NOT_FOUND',
    );
    await rejectsCode(
      () => files.listFolderContents({ parent: 'fld_missing' }, ctx),
      'FOLDER_NOT_FOUND',
    );
    await rejectsCode(
      () =>
        files.listFolderContents(
          { parent: 'root' },
          { ...ctx, authorize: async () => false },
        ),
      'FORBIDDEN',
    );

    const bin = await files.createFolder({ name: 'Bin' }, ctx);
    await files.trashFolder(bin.id, ctx);
    await rejectsCode(
      () => files.listFolderContents({ parent: bin.id }, ctx),
      'FOLDER_NOT_FOUND',
    );
    const only = await files.listFolderContents(
      { parent: bin.id, trashed: 'only' },
      ctx,
    );
    assert.equal(only.parentId, bin.id);
    assert.deepEqual(only.path, [{ id: bin.id, name: 'Bin' }]);
  });
});

test('contents page defaults to 1 and limit defaults to 50', async () => {
  await withFolders(true, async (files) => {
    const bulk = await files.createFolder({ name: 'Bulk' }, ctx);
    await rejectsCode(
      () => files.listFolderContents({ parent: bulk.id, limit: 101 }, ctx),
      'LIST_QUERY_INVALID',
    );
    await rejectsCode(
      () => files.listFolderContents({ parent: bulk.id, page: 0 }, ctx),
      'LIST_QUERY_INVALID',
    );
    await rejectsCode(
      () => files.listFolderContents({ parent: bulk.id, page: -1 }, ctx),
      'LIST_QUERY_INVALID',
    );
    await rejectsCode(
      () => files.listFolderContents({ parent: bulk.id, page: 1.5 }, ctx),
      'LIST_QUERY_INVALID',
    );
    await rejectsCode(
      () => files.listFolderContents({ parent: bulk.id, limit: 0 }, ctx),
      'LIST_QUERY_INVALID',
    );

    for (let index = 0; index < 51; index += 1) {
      await files.createFolder(
        { name: `n-${String(index).padStart(2, '0')}`, parentId: bulk.id },
        ctx,
      );
    }
    const first = await files.listFolderContents({ parent: bulk.id }, ctx);
    assert.equal(first.page, 1);
    assert.equal(first.limit, 50);
    assert.equal(first.total, 51);
    assert.equal(first.items.length, 50);
    assert.equal(first.items[0]?.name, 'n-00');
    assert.equal(first.items[49]?.name, 'n-49');
    assert.equal(
      first.items.every((item) => item.kind === 'folder'),
      true,
    );

    const second = await files.listFolderContents(
      { parent: bulk.id, page: 2 },
      ctx,
    );
    assert.equal(second.page, 2);
    assert.equal(second.limit, 50);
    assert.equal(second.total, 51);
    assert.equal(second.items.length, 1);
    assert.equal(second.items[0]?.name, 'n-50');
    const firstIds = new Set(first.items.map((item) => item.id));
    assert.equal(firstIds.has(second.items[0]?.id ?? ''), false);

    const past = await files.listFolderContents(
      { parent: bulk.id, page: 3 },
      ctx,
    );
    assert.equal(past.page, 3);
    assert.equal(past.total, 51);
    assert.deepEqual(past.items, []);
  });
});

test('folders off: contents throws FOLDERS_DISABLED and does not read', async () => {
  await withFolders(false, async (files, dir) => {
    await rejectsCode(
      () => files.listFolderContents({ parent: 'root' }, ctx),
      'FOLDERS_DISABLED',
    );
    await rejectsCode(
      () => files.listFolderContents({}, ctx),
      'FOLDERS_DISABLED',
    );
    assert.equal(existsSync(path.join(dir, 'meta.sqlite')), false);
  });
});
