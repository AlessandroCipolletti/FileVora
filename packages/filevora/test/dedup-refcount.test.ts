import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import sharp from 'sharp';
import {
  assetObjectKey,
  contentObjectKey,
  createId,
  sha256,
  tenantPath,
} from '../dist/ids.js';
import { hostSql } from '../dist/metadata/host-sql.js';
import { migrate } from '../dist/metadata/migrate.js';
import { openMysql } from '../dist/metadata/mysql-sql.js';
import { openPostgres } from '../dist/metadata/postgres-sql.js';
import { openSqlite, type Sql } from '../dist/metadata/sqlite.js';
import { runCleanup } from '../dist/retention/cleanup.js';
import {
  attachContent,
  detachContent,
  finalizeContentRelease,
} from '../dist/server/content-ref.js';
import type { Files } from '../dist/server/index.js';
import { createS3Storage } from '../dist/storage/s3.js';
import { startS3Emulator } from '../dist/storage/s3-emulator.js';
import { readAll } from '../dist/storage/stage.js';
import type { StorageDriver } from '../dist/types/index.js';
import { startLocalStack } from './local-stack.ts';
import { PNG, uploadPng } from './trash-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const TENANT = principal.tenantId;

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

async function readObject(
  storage: StorageDriver,
  key: string,
): Promise<Buffer | null> {
  if (!(await storage.headObject(key))) return null;
  return Buffer.from(await readAll(await storage.getObject(key)));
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

async function seedRaceContent(
  sql: Sql,
  storage: StorageDriver,
  label: string,
): Promise<{ contentId: string; key: string; body: Buffer }> {
  const contentId = createId('cnt');
  const body = Buffer.from(`race-${label}-${contentId}`);
  const key = contentObjectKey(TENANT, contentId, 'original', 'bin');
  await storage.putObject({
    key,
    body,
    contentType: 'application/octet-stream',
  });
  const now = new Date().toISOString();
  await sql.run(
    `INSERT INTO filevora_contents (
      id, tenant_id, checksum, bytes, detected_mime, storage_key,
      ref_count, purge_state, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'application/octet-stream', ?, 1, 'active', ?, ?)`,
    [contentId, TENANT, sha256(body), body.byteLength, key, now, now],
  );
  return { contentId, key, body };
}

async function assertStillReferenced(
  sql: Sql,
  storage: StorageDriver,
  seeded: { contentId: string; key: string; body: Buffer },
): Promise<void> {
  const finalized = await finalizeContentRelease(
    sql,
    storage,
    seeded.contentId,
  );
  assert.equal(finalized.released, false);
  assert.equal(finalized.bytesFreed, 0);
  assert.deepEqual(await readObject(storage, seeded.key), seeded.body);
  const row = await sql.get<{ ref_count: number; purge_state: string }>(
    'SELECT ref_count, purge_state FROM filevora_contents WHERE id = ?',
    [seeded.contentId],
  );
  assert.ok(row);
  assert.equal(Number(row.ref_count), 1);
  assert.equal(row.purge_state, 'active');
}

function emulatorStorage(endpoint: string): StorageDriver {
  return createS3Storage({
    endpoint,
    bucket: 'filevora-test',
    region: 'us-east-1',
    accessKeyId: 'test',
    secretAccessKey: 'test-secret-value',
    forcePathStyle: true,
  } as Parameters<typeof createS3Storage>[0]);
}

interface WorkerNote {
  ok?: boolean;
  message?: string;
  phase?: 'locked' | 'starting';
}

function spawnRefcountWorker(
  database: string,
  op: 'attach' | 'detach',
  contentId: string,
  hold: boolean,
): Worker {
  return new Worker(new URL('./dedup-refcount-worker.ts', import.meta.url), {
    execArgv: [
      '--experimental-strip-types',
      '--disable-warning=ExperimentalWarning',
    ],
    workerData: { database, op, contentId, hold },
  });
}

/** True when another connection already holds the SQLite write lock. */
function sqliteWriteLockHeld(database: string): boolean {
  const db = new DatabaseSync(database);
  db.exec('PRAGMA busy_timeout = 150');
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec('ROLLBACK');
    return false;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/locked|busy/i.test(message)) return true;
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Detach holds the write lock after reading the content row. Attach then
 * blocks on `BEGIN IMMEDIATE`. The probe must fail to take that lock before
 * detach is released, so a fast sequential run cannot pass this test.
 */
function sqliteOverlap(database: string, contentId: string): Promise<void> {
  const detach = spawnRefcountWorker(database, 'detach', contentId, true);
  let attach: Worker | undefined;
  return new Promise<void>((resolve, reject) => {
    let detachDone = false;
    let attachDone = false;
    let failed = false;
    const fail = (error: Error) => {
      if (failed) return;
      failed = true;
      clearTimeout(timer);
      detach.postMessage('release');
      const stop = Promise.all([detach.terminate(), attach?.terminate()]);
      void stop.finally(() => reject(error));
    };
    const timer = setTimeout(() => {
      fail(new Error('SQLite refcount overlap timed out'));
    }, 10_000);
    const finish = () => {
      if (failed || !detachDone || !attachDone) return;
      clearTimeout(timer);
      resolve();
    };
    const watch = (worker: Worker, which: 'detach' | 'attach') => {
      worker.on('message', (message: WorkerNote) => {
        if (message.phase === 'locked' && which === 'detach') {
          attach = spawnRefcountWorker(database, 'attach', contentId, false);
          watch(attach, 'attach');
          return;
        }
        if (message.phase === 'starting' && which === 'attach') {
          try {
            if (!sqliteWriteLockHeld(database)) {
              fail(
                new Error(
                  'attach did not overlap the detach transaction on SQLite',
                ),
              );
              return;
            }
          } catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)));
            return;
          }
          detach.postMessage('release');
          return;
        }
        if (message.ok === false) {
          fail(new Error(message.message ?? `${which} refcount worker failed`));
          return;
        }
        if (message.ok === true) {
          if (which === 'detach') detachDone = true;
          else attachDone = true;
          finish();
        }
      });
      worker.on('error', (error) => fail(error));
      worker.on('exit', (code) => {
        if (code !== 0) {
          fail(new Error(`${which} refcount worker exited ${code}`));
        }
      });
    };
    watch(detach, 'detach');
  });
}

/**
 * Detach locks the content row and waits. Attach must block on that lock
 * before detach commits. `waitingLocks` counts sessions waiting on it.
 */
async function holdLockOverlap(
  input: {
    primary: Sql;
    secondary: Sql;
    contentId: string;
    open: () => Promise<Sql>;
  },
  waitingLocks: (sql: Sql) => Promise<number>,
): Promise<void> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holding!: () => void;
  const held = new Promise<void>((resolve) => {
    holding = resolve;
  });
  let paused = false;
  const gated: Sql = {
    dialect: input.primary.dialect,
    exec: (statement) => input.primary.exec(statement),
    all: (statement, params) => input.primary.all(statement, params),
    run: (statement, params) => input.primary.run(statement, params),
    transaction: (fn) => input.primary.transaction(fn),
    close: () => input.primary.close(),
    async get<T>(
      statement: string,
      params?: unknown[],
    ): Promise<T | undefined> {
      const row = await input.primary.get<T>(statement, params);
      if (
        !paused &&
        statement.includes('filevora_contents') &&
        statement.includes('FOR UPDATE')
      ) {
        paused = true;
        holding();
        await released;
      }
      return row;
    },
  };
  const detached = detachContent(gated, input.contentId);
  let attached: Promise<unknown> | undefined;
  try {
    await held;
    attached = attachContent(input.secondary, input.contentId);
    const watcher = await input.open();
    try {
      const deadline = Date.now() + 5_000;
      let waiting = 0;
      while (Date.now() < deadline) {
        waiting = await waitingLocks(watcher);
        if (waiting > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      if (waiting < 1) {
        throw new Error('attach did not block on the content row lock');
      }
    } finally {
      await watcher.close();
    }
    release();
    await Promise.all([detached, attached]);
  } finally {
    release();
    await Promise.allSettled([detached, ...(attached ? [attached] : [])]);
  }
}

async function exerciseRefcountRace(
  open: () => Promise<Sql>,
  storage: StorageDriver,
  overlap: (input: {
    primary: Sql;
    secondary: Sql;
    contentId: string;
  }) => Promise<void>,
): Promise<void> {
  const primary = await open();
  const secondary = await open();
  try {
    const parallel = await seedRaceContent(primary, storage, 'parallel');
    await overlap({
      primary,
      secondary,
      contentId: parallel.contentId,
    });
    await assertStillReferenced(primary, storage, parallel);

    const detachedFirst = await seedRaceContent(primary, storage, 'detach');
    const detached = await detachContent(primary, detachedFirst.contentId);
    assert.equal(detached.release, true);
    assert.deepEqual(
      await readObject(storage, detachedFirst.key),
      detachedFirst.body,
    );
    await attachContent(secondary, detachedFirst.contentId);
    await assertStillReferenced(primary, storage, detachedFirst);

    const attachedFirst = await seedRaceContent(primary, storage, 'attach');
    await attachContent(secondary, attachedFirst.contentId);
    const afterAttach = await detachContent(primary, attachedFirst.contentId);
    assert.equal(afterAttach.release, false);
    await assertStillReferenced(primary, storage, attachedFirst);

    const released = await seedRaceContent(primary, storage, 'release');
    const gone = await detachContent(primary, released.contentId);
    assert.equal(gone.release, true);
    const finalized = await finalizeContentRelease(
      primary,
      storage,
      released.contentId,
    );
    assert.equal(finalized.released, true);
    assert.equal(finalized.bytesFreed, released.body.byteLength);
    assert.equal(await readObject(storage, released.key), null);
    const missing = await primary.get<{ id: string }>(
      'SELECT id FROM filevora_contents WHERE id = ?',
      [released.contentId],
    );
    assert.equal(missing, undefined);
  } finally {
    await primary.close();
    await secondary.close();
  }
}

test('attach during detach keeps the object (sqlite)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-dedup-race-sqlite-'));
  const database = path.join(dir, 'meta.sqlite');
  const emulator = await startS3Emulator({
    bucket: 'filevora-test',
    secret: 'test-secret-value',
  });
  const storage = emulatorStorage(emulator.url);
  const setup = openSqlite(database);
  try {
    await migrate(setup, 'sqlite');
  } finally {
    await setup.close();
  }
  try {
    await exerciseRefcountRace(
      () => Promise.resolve(openSqlite(database)),
      storage,
      ({ contentId }) => sqliteOverlap(database, contentId),
    );
  } finally {
    await storage.close?.();
    await emulator.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('attach during detach keeps the object (postgres)', async (t) => {
  const url = process.env.FILEVORA_POSTGRES_URL;
  if (!url) {
    t.skip('FILEVORA_POSTGRES_URL is not set');
    return;
  }
  const schema = `filevora_dedup_race_${Date.now()}_${process.pid}`;
  const emulator = await startS3Emulator({
    bucket: 'filevora-test',
    secret: 'test-secret-value',
  });
  const storage = emulatorStorage(emulator.url);
  const setup = await openPostgres(url, schema);
  try {
    await migrate(setup, 'postgres');
  } finally {
    await setup.close();
  }
  try {
    await exerciseRefcountRace(
      () => openPostgres(url, schema),
      storage,
      ({ primary, secondary, contentId }) =>
        holdLockOverlap(
          {
            primary,
            secondary,
            contentId,
            open: () => openPostgres(url, schema),
          },
          async (watcher) => {
            // A row-lock waiter shows up as locktype transactionid (relation
            // is null), with the blocked statement still in pg_stat_activity.
            const row = await watcher.get<{ n: number }>(
              `SELECT COUNT(*)::int AS n FROM pg_stat_activity
               WHERE datname = current_database()
                 AND wait_event_type = 'Lock'
                 AND query LIKE '%filevora_contents%'
                 AND pid <> pg_backend_pid()`,
            );
            return Number(row?.n ?? 0);
          },
        ),
    );
  } finally {
    await storage.close?.();
    await emulator.close();
    const cleanup = await openPostgres(url, 'public');
    try {
      await cleanup.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await cleanup.close();
    }
  }
});

test('attach during detach keeps the object (mysql)', async (t) => {
  const baseUrl = process.env.FILEVORA_MYSQL_URL;
  if (!baseUrl) {
    t.skip('FILEVORA_MYSQL_URL is not set');
    return;
  }
  const dbName = `filevora_dedup_race_${Date.now()}_${process.pid}`;
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${dbName}`;
  const isolatedUrl = parsed.toString();
  const admin = await openMysql(baseUrl);
  try {
    await admin.exec(`CREATE DATABASE \`${dbName}\``);
  } finally {
    await admin.close();
  }
  const emulator = await startS3Emulator({
    bucket: 'filevora-test',
    secret: 'test-secret-value',
  });
  const storage = emulatorStorage(emulator.url);
  const setup = await openMysql(isolatedUrl);
  try {
    await migrate(setup, 'mysql');
  } finally {
    await setup.close();
  }
  try {
    await exerciseRefcountRace(
      () => openMysql(isolatedUrl),
      storage,
      ({ primary, secondary, contentId }) =>
        holdLockOverlap(
          {
            primary,
            secondary,
            contentId,
            open: () => openMysql(isolatedUrl),
          },
          async (watcher) => {
            const row = await watcher.get<{ n: number }>(
              `SELECT COUNT(*) AS n
               FROM performance_schema.data_lock_waits AS w
               INNER JOIN performance_schema.data_locks AS l
                 ON l.engine_lock_id = w.requesting_engine_lock_id
               WHERE l.object_schema = ? AND l.object_name = 'filevora_contents'`,
              [dbName],
            );
            return Number(row?.n ?? 0);
          },
        ),
    );
  } finally {
    await storage.close?.();
    await emulator.close();
    const cleanup = await openMysql(baseUrl);
    try {
      await cleanup.exec(`DROP DATABASE IF EXISTS \`${dbName}\``);
    } finally {
      await cleanup.close();
    }
  }
});
