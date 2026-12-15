/**
 * 1.9.0 placeholder_json on filevora_contents (ADR 0041 step 02).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  PLACEHOLDER_ALGORITHM_VERSION,
  type Placeholder,
} from '../dist/placeholders/types.js';
import {
  applyPlaceholdersToRecords,
  getContentPlaceholder,
  loadPlaceholdersByContentIds,
  parsePlaceholderJson,
  serializePlaceholder,
  setContentPlaceholder,
  toRecord,
} from '../dist/placeholders/store.js';
import { migrate } from '../dist/metadata/migrate.js';
import { openSqlite, type Sql } from '../dist/metadata/sqlite.js';
import type { FileRecord } from '../dist/types/index.js';

const NOW = '2026-12-15T12:00:00.000Z';
const CONTENT_ID = 'cnt_placeholder_store';

const SAMPLE: Placeholder = {
  v: PLACEHOLDER_ALGORITHM_VERSION,
  thumbhash: 'dGh1bWJoYXNo',
  dominantColor: '#336699',
  isDark: true,
  textColor: '#ffffff',
  width: 4032,
  height: 3024,
  aspectRatio: 1.3333,
  source: 'original',
};

async function withSqlite(fn: (sql: Sql) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-placeholder-store-'));
  const sql = openSqlite(path.join(dir, 'meta.sqlite'));
  try {
    await fn(sql);
  } finally {
    await sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('migrate adds nullable placeholder_json on filevora_contents', async () => {
  await withSqlite(async (sql) => {
    await migrate(sql, 'sqlite');
    await migrate(sql, 'sqlite');
    const columns = await sql.all<{ name: string }>(
      'PRAGMA table_info(filevora_contents)',
    );
    const column = columns.find((row) => row.name === 'placeholder_json');
    assert.ok(column, 'missing placeholder_json column');
  });
});

test('placeholder store round-trips on content rows', async () => {
  await withSqlite(async (sql) => {
    await migrate(sql, 'sqlite');
    await sql.run(
      `INSERT INTO filevora_contents
        (id, tenant_id, checksum, bytes, detected_mime, created_at, updated_at)
       VALUES (?, 'tenant-a', ?, 100, 'image/jpeg', ?, ?)`,
      [CONTENT_ID, 'a'.repeat(64), NOW, NOW],
    );
    assert.equal(await getContentPlaceholder(sql, CONTENT_ID), null);
    await setContentPlaceholder(sql, CONTENT_ID, SAMPLE);
    const loaded = await getContentPlaceholder(sql, CONTENT_ID);
    assert.deepEqual(loaded, SAMPLE);
    const raw = await sql.get<{ placeholder_json: string | null }>(
      'SELECT placeholder_json FROM filevora_contents WHERE id = ?',
      [CONTENT_ID],
    );
    assert.deepEqual(parsePlaceholderJson(raw?.placeholder_json), SAMPLE);
    assert.equal(serializePlaceholder(SAMPLE), raw?.placeholder_json);
    await setContentPlaceholder(sql, CONTENT_ID, null);
    assert.equal(await getContentPlaceholder(sql, CONTENT_ID), null);
  });
});

test('parsePlaceholderJson rejects corrupt or unsupported payloads', () => {
  assert.equal(parsePlaceholderJson(null), null);
  assert.equal(parsePlaceholderJson(''), null);
  assert.equal(parsePlaceholderJson('not-json'), null);
  assert.equal(parsePlaceholderJson('{"v":2}'), null);
  assert.equal(
    parsePlaceholderJson(
      JSON.stringify({ ...SAMPLE, source: 'unknown-source' }),
    ),
    null,
  );
});

test('toRecord merges placeholder without mutating the input', () => {
  const base: FileRecord = {
    id: 'file_test',
    tenantId: 'tenant-a',
    ownerId: 'user-a',
    originalName: 'photo.jpg',
    parentId: null,
    displayName: 'file_test',
    declaredMime: 'image/jpeg',
    detectedMime: 'image/jpeg',
    bytes: 100,
    checksum: null,
    visibility: 'private',
    uploadState: 'verified',
    processingState: 'ready',
    preset: null,
    metadata: {},
    attrs: {},
    tags: [],
    libraryHidden: false,
    textContent: null,
    pinned: false,
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
    variants: [],
  };
  const merged = toRecord(base, SAMPLE);
  assert.equal(base.placeholder, undefined);
  assert.deepEqual(merged.placeholder, SAMPLE);
  assert.equal(toRecord(base, undefined), base);
  assert.deepEqual(toRecord(base, null).placeholder, null);
});

test('loadPlaceholdersByContentIds batches placeholder_json in one query', async () => {
  await withSqlite(async (sql) => {
    await migrate(sql);
    await sql.run(
      `INSERT INTO filevora_contents
        (id, tenant_id, checksum, bytes, detected_mime, placeholder_json, created_at, updated_at)
       VALUES (?, 'tenant-a', ?, 100, 'image/jpeg', ?, ?, ?)`,
      [CONTENT_ID, 'a'.repeat(64), serializePlaceholder(SAMPLE), NOW, NOW],
    );
    const map = await loadPlaceholdersByContentIds(sql, [
      CONTENT_ID,
      'missing',
    ]);
    assert.equal(map.size, 2);
    assert.deepEqual(map.get(CONTENT_ID), SAMPLE);
    assert.equal(map.get('missing'), null);
    const record: FileRecord = {
      id: 'file_batch',
      tenantId: 'tenant-a',
      ownerId: 'user-a',
      originalName: 'x.png',
      parentId: null,
      displayName: 'file_batch',
      declaredMime: 'image/png',
      detectedMime: 'image/png',
      bytes: 1,
      checksum: null,
      visibility: 'private',
      uploadState: 'verified',
      processingState: 'ready',
      preset: null,
      metadata: {},
      attrs: {},
      tags: [],
      libraryHidden: false,
      textContent: null,
      pinned: false,
      createdAt: NOW,
      updatedAt: NOW,
      deletedAt: null,
      variants: [],
    };
    applyPlaceholdersToRecords([record], [CONTENT_ID], map);
    assert.deepEqual(record.placeholder, SAMPLE);
  });
});
