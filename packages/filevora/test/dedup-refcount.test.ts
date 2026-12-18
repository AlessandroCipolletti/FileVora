import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import sharp from 'sharp';
import {
  assetObjectKey,
  contentObjectKey,
  createId,
  sha256,
  tenantPath,
} from '../dist/ids.js';
import { hostSql } from '../dist/metadata/host-sql.js';
import { openSqlite } from '../dist/metadata/sqlite.js';
import { runCleanup } from '../dist/retention/cleanup.js';
import type { Files } from '../dist/server/index.js';
import { createS3Storage } from '../dist/storage/s3.js';
import type { StorageDriver } from '../dist/types/index.js';
import { startLocalStack } from './local-stack.ts';
import { PNG, uploadPng } from './trash-helpers.ts';
import { principal, readObject, TENANT } from './dedup-refcount-helpers.ts';

interface SharedPair {
  fileA: string;
  fileB: string;
  contentId: string;
  originalKey: string;
  versionKey: string;
  originalBody: Buffer;
  versionBody: Buffer;
  exclusiveKey: string;
}

async function prefixBytes(
  storage: StorageDriver,
  prefix: string,
): Promise<number> {
  const listed = await storage.list(prefix);
  let total = 0;
  for (const item of listed) {
    if (item.key.startsWith(prefix)) total += item.bytes;
  }
  return total;
}

function openMeta(dir: string): DatabaseSync {
  return new DatabaseSync(path.join(dir, 'meta.sqlite'));
}

async function uploadBody(files: Files, body: Buffer, filename: string) {
  const session = await files.createUpload(
    { filename, mimeType: 'image/png', bytes: body.byteLength },
    { principal },
  );
  await files.writePart(session.id, 1, body, { principal });
  return files.completeUpload(session.id, {}, { principal });
}

/**
 * Point two uploaded files at one content row. Uploads themselves must not
 * have created that row (`dedup.mode` stays off).
 */
async function linkShared(
  dir: string,
  storage: StorageDriver,
  fileA: string,
  fileB: string,
  originalBody: Buffer,
): Promise<SharedPair> {
  const db = openMeta(dir);
  const contents = db
    .prepare('SELECT COUNT(*) AS n FROM filevora_contents')
    .get() as {
    n: number;
  };
  assert.equal(contents.n, 0);
  for (const fileId of [fileA, fileB]) {
    const row = db
      .prepare('SELECT content_id FROM filevora_assets WHERE id = ?')
      .get(fileId) as { content_id: string | null };
    assert.equal(row.content_id, null);
  }
  const contentId = createId('cnt');
  const versionId = createId('cver');
  const originalKey = contentObjectKey(TENANT, contentId, 'original', 'png');
  const versionKey = contentObjectKey(TENANT, contentId, 'preview', 'bin');
  const versionBody = Buffer.from(`shared-preview-${contentId}`);
  const exclusiveKey = assetObjectKey(TENANT, fileA, 'exclusive', 'bin');
  await storage.putObject({
    key: originalKey,
    body: originalBody,
    contentType: 'image/png',
  });
  await storage.putObject({
    key: versionKey,
    body: versionBody,
    contentType: 'application/octet-stream',
  });
  await storage.putObject({
    key: exclusiveKey,
    body: Buffer.from('exclusive-leftover'),
    contentType: 'application/octet-stream',
  });
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO filevora_contents (
      id, tenant_id, checksum, bytes, detected_mime, storage_key,
      ref_count, purge_state, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'image/png', ?, 2, 'active', ?, ?)`,
  ).run(
    contentId,
    TENANT,
    sha256(originalBody),
    originalBody.byteLength,
    originalKey,
    now,
    now,
  );
  db.prepare(
    `INSERT INTO filevora_content_versions (
      id, content_id, tenant_id, name, recipe_id, recipe_version, storage_key,
      mime, bytes, checksum, status, created_at
    ) VALUES (?, ?, ?, 'preview', 'dedup-test', 1, ?, 'application/octet-stream', ?, ?, 'ready', ?)`,
  ).run(
    versionId,
    contentId,
    TENANT,
    versionKey,
    versionBody.byteLength,
    sha256(versionBody),
    now,
  );
  const link = db.prepare(
    'UPDATE filevora_assets SET content_id = ?, original_object_key = ? WHERE id = ?',
  );
  const variant = db.prepare(
    `INSERT INTO filevora_asset_versions (
      id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes,
      checksum, status, created_at, content_version_id
    ) VALUES (?, ?, 'preview', 'dedup-test', 1, ?, 'application/octet-stream', ?, ?, 'ready', ?, ?)`,
  );
  for (const fileId of [fileA, fileB]) {
    link.run(contentId, originalKey, fileId);
    variant.run(
      createId('variant'),
      fileId,
      versionKey,
      versionBody.byteLength,
      sha256(versionBody),
      now,
      versionId,
    );
  }
  db.close();
  return {
    fileA,
    fileB,
    contentId,
    originalKey,
    versionKey,
    originalBody,
    versionBody,
    exclusiveKey,
  };
}

function contentRow(dir: string, contentId: string) {
  const db = openMeta(dir);
  const row = db
    .prepare(
      'SELECT ref_count, purge_state FROM filevora_contents WHERE id = ?',
    )
    .get(contentId) as { ref_count: number; purge_state: string } | undefined;
  db.close();
  return row;
}

function fileContentId(dir: string, fileId: string): string | null {
  const db = openMeta(dir);
  const row = db
    .prepare(
      'SELECT content_id, original_object_key FROM filevora_assets WHERE id = ?',
    )
    .get(fileId) as {
    content_id: string | null;
    original_object_key: string | null;
  };
  db.close();
  return row.content_id;
}

function fileOriginalKey(dir: string, fileId: string): string | null {
  const db = openMeta(dir);
  const row = db
    .prepare('SELECT original_object_key FROM filevora_assets WHERE id = ?')
    .get(fileId) as { original_object_key: string | null };
  db.close();
  return row.original_object_key;
}

async function assertSiblingIntact(
  storage: StorageDriver,
  shared: SharedPair,
): Promise<void> {
  assert.deepEqual(
    await readObject(storage, shared.originalKey),
    shared.originalBody,
  );
  assert.deepEqual(
    await readObject(storage, shared.versionKey),
    shared.versionBody,
  );
  assert.equal(await storage.headObject(shared.exclusiveKey), null);
  const prefix = `${tenantPath(TENANT)}/${shared.fileA}_`;
  assert.equal(await prefixBytes(storage, prefix), 0);
  const contentPrefix = `${tenantPath(TENANT)}/c/${shared.contentId}/`;
  assert.ok((await prefixBytes(storage, contentPrefix)) > 0);
}

async function assertContentReleased(
  dir: string,
  storage: StorageDriver,
  shared: SharedPair,
): Promise<void> {
  assert.equal(await readObject(storage, shared.originalKey), null);
  assert.equal(await readObject(storage, shared.versionKey), null);
  assert.equal(contentRow(dir, shared.contentId), undefined);
  const db = openMeta(dir);
  const versions = db
    .prepare(
      'SELECT COUNT(*) AS n FROM filevora_content_versions WHERE content_id = ?',
    )
    .get(shared.contentId) as { n: number };
  db.close();
  assert.equal(versions.n, 0);
  const contentPrefix = `${tenantPath(TENANT)}/c/${shared.contentId}/`;
  assert.equal(await prefixBytes(storage, contentPrefix), 0);
}

async function openService(
  label: string,
  overrides: Parameters<typeof startLocalStack>[1] = {},
) {
  const dir = mkdtempSync(path.join(tmpdir(), `filevora-dedup-${label}-`));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    trash: { enabled: true, retentionDays: 30 },
    ...overrides,
  });
  const storage = createS3Storage(stack.files.config.storage.s3);
  return { dir, stack, storage, files: stack.files };
}

async function closeService(opened: {
  dir: string;
  stack: { files: Files; closeEmulator: () => Promise<void> };
  storage: StorageDriver;
}): Promise<void> {
  await opened.storage.close?.();
  await opened.stack.files.close();
  await opened.stack.closeEmulator();
  rmSync(opened.dir, { recursive: true, force: true });
}

test('purge drops exclusive bytes and keeps a shared original for the sibling', async () => {
  const opened = await openService('purge');
  try {
    const first = await uploadPng(opened.files, principal, {
      filename: 'a.png',
    });
    const second = await uploadPng(opened.files, principal, {
      filename: 'b.png',
    });
    const shared = await linkShared(
      opened.dir,
      opened.storage,
      first.id,
      second.id,
      Buffer.from(PNG),
    );
    const exclusive = await prefixBytes(
      opened.storage,
      `${tenantPath(TENANT)}/${shared.fileA}_`,
    );
    assert.ok(exclusive > 0);
    const purged = await opened.files.purge(shared.fileA, { principal });
    assert.deepEqual(Object.keys(purged).sort(), [
      'bytesFreed',
      'contentStillReferenced',
    ]);
    assert.equal(purged.bytesFreed, exclusive);
    assert.equal(purged.contentStillReferenced, true);
    await assertSiblingIntact(opened.storage, shared);
    const row = contentRow(opened.dir, shared.contentId);
    assert.equal(Number(row?.ref_count), 1);
    assert.equal(row?.purge_state, 'active');
    const live = await opened.files.get(shared.fileB, { principal });
    assert.equal(live.id, shared.fileB);

    const siblingExclusive = await prefixBytes(
      opened.storage,
      `${tenantPath(TENANT)}/${shared.fileB}_`,
    );
    const sharedBytes = await prefixBytes(
      opened.storage,
      `${tenantPath(TENANT)}/c/${shared.contentId}/`,
    );
    const last = await opened.files.purge(shared.fileB, { principal });
    assert.equal(last.contentStillReferenced, false);
    assert.equal(last.bytesFreed, siblingExclusive + sharedBytes);
    await assertContentReleased(opened.dir, opened.storage, shared);
  } finally {
    await closeService(opened);
  }
});

test('a file with no content id still prefix-deletes and omits the new fields', async () => {
  const opened = await openService('plain');
  try {
    const record = await uploadPng(opened.files, principal, {
      filename: 'plain.png',
    });
    const db = openMeta(opened.dir);
    const row = db
      .prepare(
        'SELECT content_id, original_object_key FROM filevora_assets WHERE id = ?',
      )
      .get(record.id) as {
      content_id: string | null;
      original_object_key: string;
    };
    const contents = db
      .prepare('SELECT COUNT(*) AS n FROM filevora_contents')
      .get() as { n: number };
    db.close();
    assert.equal(row.content_id, null);
    assert.equal(contents.n, 0);
    assert.ok(await opened.storage.headObject(row.original_object_key));
    const purged = await opened.files.purge(record.id, { principal });
    assert.deepEqual(purged, {});
    assert.equal(
      await opened.storage.headObject(row.original_object_key),
      null,
    );
    assert.equal(
      await prefixBytes(opened.storage, `${tenantPath(TENANT)}/${record.id}_`),
      0,
    );
  } finally {
    await closeService(opened);
  }
});

test('empty trash releases a shared original only after the last sibling', async () => {
  const opened = await openService('empty');
  try {
    const first = await uploadPng(opened.files, principal, {
      filename: 'a.png',
    });
    const second = await uploadPng(opened.files, principal, {
      filename: 'b.png',
    });
    const shared = await linkShared(
      opened.dir,
      opened.storage,
      first.id,
      second.id,
      Buffer.from(PNG),
    );
    await opened.files.trash(shared.fileA, { principal });
    const emptied = await opened.files.emptyTrash({ principal });
    assert.equal(emptied.filesPurged, 1);
    assert.deepEqual(
      emptied.items.map((item) => item.fileId),
      [shared.fileA],
    );
    await assertSiblingIntact(opened.storage, shared);
    assert.equal(
      Number(contentRow(opened.dir, shared.contentId)?.ref_count),
      1,
    );
    await opened.files.trash(shared.fileB, { principal });
    const last = await opened.files.emptyTrash({ principal });
    assert.equal(last.filesPurged, 1);
    await assertContentReleased(opened.dir, opened.storage, shared);
  } finally {
    await closeService(opened);
  }
});

test('expired trash releases a shared original only after the last sibling', async () => {
  const opened = await openService('expired');
  try {
    const first = await uploadPng(opened.files, principal, {
      filename: 'a.png',
    });
    const second = await uploadPng(opened.files, principal, {
      filename: 'b.png',
    });
    const shared = await linkShared(
      opened.dir,
      opened.storage,
      first.id,
      second.id,
      Buffer.from(PNG),
    );
    await opened.files.trash(shared.fileA, { principal });
    const db = openMeta(opened.dir);
    db.prepare('UPDATE filevora_assets SET purge_after = ? WHERE id = ?').run(
      new Date(Date.now() - 60_000).toISOString(),
      shared.fileA,
    );
    db.close();
    const expired = await opened.files.purgeExpiredTrash({}, { principal });
    assert.equal(expired.filesPurged, 1);
    await assertSiblingIntact(opened.storage, shared);
    assert.equal(
      Number(contentRow(opened.dir, shared.contentId)?.ref_count),
      1,
    );
    await opened.files.trash(shared.fileB, { principal });
    const again = openMeta(opened.dir);
    again
      .prepare('UPDATE filevora_assets SET purge_after = ? WHERE id = ?')
      .run(new Date(Date.now() - 60_000).toISOString(), shared.fileB);
    again.close();
    const last = await opened.files.purgeExpiredTrash({}, { principal });
    assert.equal(last.filesPurged, 1);
    await assertContentReleased(opened.dir, opened.storage, shared);
  } finally {
    await closeService(opened);
  }
});

test('retention sweep releases a shared original only after the last sibling', async () => {
  const opened = await openService('retain', {
    retention: { enabled: true, maxAgeDays: 1, gracePeriodDays: 0 },
  });
  try {
    const first = await uploadPng(opened.files, principal, {
      filename: 'a.png',
    });
    const second = await uploadPng(opened.files, principal, {
      filename: 'b.png',
    });
    const shared = await linkShared(
      opened.dir,
      opened.storage,
      first.id,
      second.id,
      Buffer.from(PNG),
    );
    const age = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const db = openMeta(opened.dir);
    db.prepare('UPDATE filevora_assets SET created_at = ? WHERE id = ?').run(
      age,
      shared.fileA,
    );
    db.close();
    const swept = await opened.files.retentionSweep({}, { principal });
    assert.equal(swept.filesDeleted, 1);
    await assertSiblingIntact(opened.storage, shared);
    const live = await opened.files.get(shared.fileB, { principal });
    assert.equal(live.id, shared.fileB);
    const next = openMeta(opened.dir);
    next
      .prepare('UPDATE filevora_assets SET created_at = ? WHERE id = ?')
      .run(age, shared.fileB);
    next.close();
    const last = await opened.files.retentionSweep({}, { principal });
    assert.equal(last.filesDeleted, 1);
    await assertContentReleased(opened.dir, opened.storage, shared);
  } finally {
    await closeService(opened);
  }
});

test('retention without the service hook still keeps a referenced content object', async () => {
  const opened = await openService('inline', {
    retention: { enabled: true, maxAgeDays: 1, gracePeriodDays: 0 },
  });
  const sql = hostSql(openSqlite(path.join(opened.dir, 'meta.sqlite')));
  try {
    const first = await uploadPng(opened.files, principal, {
      filename: 'a.png',
    });
    const second = await uploadPng(opened.files, principal, {
      filename: 'b.png',
    });
    const shared = await linkShared(
      opened.dir,
      opened.storage,
      first.id,
      second.id,
      Buffer.from(PNG),
    );
    const age = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const db = openMeta(opened.dir);
    db.prepare('UPDATE filevora_assets SET created_at = ? WHERE id = ?').run(
      age,
      shared.fileA,
    );
    db.close();
    const report = await runCleanup({
      sql,
      storage: opened.storage,
      retention: {
        enabled: true,
        maxAgeDays: 1,
        unusedAfterDays: null,
        gracePeriodDays: 0,
        cleanupIntervalMinutes: 60,
      },
      uploadTtlSeconds: 3600,
      tenantId: TENANT,
      purgeEmbeddings: true,
    });
    assert.equal(report.filesDeleted, 1);
    await assertSiblingIntact(opened.storage, shared);
    assert.equal(
      Number(contentRow(opened.dir, shared.contentId)?.ref_count),
      1,
    );
  } finally {
    await sql.close();
    await closeService(opened);
  }
});

test('transform replace copies a shared original aside before writing', async () => {
  const opened = await openService('cow');
  try {
    const png = await sharp({
      create: {
        width: 16,
        height: 16,
        channels: 3,
        background: { r: 20, g: 40, b: 60 },
      },
    })
      .png()
      .toBuffer();
    const first = await uploadBody(opened.files, png, 'a.png');
    const second = await uploadBody(opened.files, png, 'b.png');
    const shared = await linkShared(
      opened.dir,
      opened.storage,
      first.id,
      second.id,
      png,
    );
    const replaced = await opened.files.transform(
      shared.fileB,
      { replace: true, operations: [{ op: 'image.resize', width: 8 }] },
      { principal },
    );
    assert.equal(replaced.replace, true);
    assert.equal(replaced.fileId, shared.fileB);
    assert.deepEqual(
      await readObject(opened.storage, shared.originalKey),
      shared.originalBody,
    );
    assert.deepEqual(
      await readObject(opened.storage, shared.versionKey),
      shared.versionBody,
    );
    assert.equal(fileContentId(opened.dir, shared.fileA), shared.contentId);
    assert.equal(fileContentId(opened.dir, shared.fileB), null);
    assert.equal(
      Number(contentRow(opened.dir, shared.contentId)?.ref_count),
      1,
    );
    const rewritten = fileOriginalKey(opened.dir, shared.fileB);
    assert.ok(rewritten);
    assert.notEqual(rewritten, shared.originalKey);
    const next = await readObject(opened.storage, rewritten);
    assert.ok(next);
    assert.notDeepEqual(next, shared.originalBody);
    const survivor = await opened.files.get(shared.fileA, { principal });
    assert.equal(survivor.id, shared.fileA);
  } finally {
    await closeService(opened);
  }
});

test('purge keeps a shared HLS prefix until the last reference', async () => {
  const opened = await openService('hls');
  try {
    const first = await uploadPng(opened.files, principal, {
      filename: 'a.png',
    });
    const second = await uploadPng(opened.files, principal, {
      filename: 'b.png',
    });
    const shared = await linkShared(
      opened.dir,
      opened.storage,
      first.id,
      second.id,
      Buffer.from(PNG),
    );
    const sharedHls = `${tenantPath(TENANT)}/c/${shared.contentId}/hls/hlp_pkg/master.m3u8`;
    const sharedBody = Buffer.from('#EXTM3U\n# shared\n');
    const exclusiveHls = `${tenantPath(TENANT)}/${shared.fileA}_hls/hlp_old/master.m3u8`;
    await opened.storage.putObject({
      key: sharedHls,
      body: sharedBody,
      contentType: 'application/vnd.apple.mpegurl',
    });
    await opened.storage.putObject({
      key: exclusiveHls,
      body: Buffer.from('#EXTM3U\n# exclusive\n'),
      contentType: 'application/vnd.apple.mpegurl',
    });
    await opened.files.purge(shared.fileA, { principal });
    assert.deepEqual(await readObject(opened.storage, sharedHls), sharedBody);
    assert.equal(await opened.storage.headObject(exclusiveHls), null);
    await assertSiblingIntact(opened.storage, shared);
    await opened.files.purge(shared.fileB, { principal });
    assert.equal(await readObject(opened.storage, sharedHls), null);
    await assertContentReleased(opened.dir, opened.storage, shared);
  } finally {
    await closeService(opened);
  }
});

test('quarantine leaves a content-owned object for the other file', async () => {
  const opened = await openService('quarantine', {
    safety: {
      scanner: {
        async scan() {
          return 'infected';
        },
      },
    },
  });
  try {
    const session = await opened.files.createUpload(
      {
        filename: 'infected.png',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
      },
      { principal },
    );
    await opened.files.writePart(session.id, 1, PNG, { principal });
    const key = assetObjectKey(TENANT, session.fileId, 'original', 'png');
    const sibling = createId('file');
    const contentId = createId('cnt');
    const now = new Date().toISOString();
    const db = openMeta(opened.dir);
    db.prepare(
      `INSERT INTO filevora_contents (
        id, tenant_id, checksum, bytes, detected_mime, storage_key,
        ref_count, purge_state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'image/png', ?, 2, 'active', ?, ?)`,
    ).run(contentId, TENANT, sha256(PNG), PNG.byteLength, key, now, now);
    db.prepare('UPDATE filevora_assets SET content_id = ? WHERE id = ?').run(
      contentId,
      session.fileId,
    );
    db.prepare(
      `INSERT INTO filevora_assets (
        id, tenant_id, owner_id, original_name, declared_mime, detected_mime, bytes,
        original_object_key, visibility, upload_state, processing_state, metadata_json,
        pinned, created_at, updated_at, content_id
      ) VALUES (?, ?, ?, 'sibling.png', 'image/png', 'image/png', ?, ?, 'private', 'verified', 'ready', '{}', 0, ?, ?, ?)`,
    ).run(
      sibling,
      TENANT,
      principal.id,
      PNG.byteLength,
      key,
      now,
      now,
      contentId,
    );
    db.close();
    const record = await opened.files.completeUpload(
      session.id,
      {},
      { principal },
    );
    assert.equal(record.processingState, 'quarantined');
    assert.deepEqual(await readObject(opened.storage, key), Buffer.from(PNG));
    assert.equal(Number(contentRow(opened.dir, contentId)?.ref_count), 2);
    assert.equal(contentRow(opened.dir, contentId)?.purge_state, 'active');
    const dbAfter = openMeta(opened.dir);
    const siblingKey = dbAfter
      .prepare('SELECT original_object_key FROM filevora_assets WHERE id = ?')
      .get(sibling) as { original_object_key: string };
    dbAfter.close();
    assert.equal(siblingKey.original_object_key, key);
  } finally {
    await closeService(opened);
  }
});
