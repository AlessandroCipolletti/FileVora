import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isFileSdkError } from '../dist/errors/error.js';
import type { HostDialect } from '../dist/metadata/host-schema.js';
import type { Sql } from '../dist/metadata/sqlite.js';
import { startLocalStack } from './local-stack.ts';
import { createMockGemini } from './search-helpers.ts';
import {
  assertJobsEventsTables,
  assertUsageIndexes,
  countTableRows,
  FIXTURE,
  runMigrateCli,
  seed05xDatabase,
  type TrashMigrationRow,
} from './schema-upgrade-fixture.ts';

/** 1.7.0 content tables, nullable content links, and the checksum lookup index (ADR 0039). */
async function assertContentDedupSchema(
  sql: Sql,
  dialect: HostDialect,
): Promise<void> {
  const asset = await sql.get<{ content_id: string | null }>(
    'SELECT content_id FROM filevora_assets WHERE id = ?',
    ['file_05x_photo_01'],
  );
  assert.ok(asset, 'seeded asset missing after migrate');
  assert.equal(asset.content_id, null);

  const version = await sql.get<{ content_version_id: string | null }>(
    'SELECT content_version_id FROM filevora_asset_versions WHERE id = ?',
    ['ver_05x_photo_01_thumb'],
  );
  assert.ok(version, 'seeded version missing after migrate');
  assert.equal(version.content_version_id, null);

  for (const table of [
    'filevora_contents',
    'filevora_content_versions',
  ] as const) {
    if (dialect === 'sqlite') {
      const row = await sql.get<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
        [table],
      );
      assert.ok(row, `missing SQLite table ${table}`);
    } else if (dialect === 'postgres') {
      const row = await sql.get<{ tablename: string }>(
        `SELECT tablename FROM pg_tables
         WHERE schemaname = current_schema() AND tablename = ?`,
        [table],
      );
      assert.ok(row, `missing PostgreSQL table ${table}`);
    } else {
      const row = await sql.get<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = DATABASE() AND table_name = ?
         LIMIT 1`,
        [table],
      );
      assert.ok(row, `missing MySQL table ${table}`);
    }
  }

  const checksumIndex = 'filevora_assets_tenant_checksum';
  if (dialect === 'sqlite') {
    const row = await sql.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?`,
      [checksumIndex],
    );
    assert.ok(row, `missing SQLite index ${checksumIndex}`);
  } else if (dialect === 'postgres') {
    const row = await sql.get<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = current_schema() AND indexname = ?`,
      [checksumIndex],
    );
    assert.ok(row, `missing PostgreSQL index ${checksumIndex}`);
  } else {
    const row = await sql.get<{ index_name: string }>(
      `SELECT index_name FROM information_schema.statistics
       WHERE table_schema = DATABASE() AND table_name = 'filevora_assets' AND index_name = ?
       LIMIT 1`,
      [checksumIndex],
    );
    assert.ok(row, `missing MySQL index ${checksumIndex}`);
  }
}

/** 1.9.0 nullable placeholder_json on shared content rows (ADR 0041). */
async function assertPlaceholderContentColumn(
  sql: Sql,
  dialect: HostDialect,
): Promise<void> {
  if (dialect === 'sqlite') {
    const columns = await sql.all<{ name: string }>(
      'PRAGMA table_info(filevora_contents)',
    );
    assert.ok(
      columns.some((column) => column.name === 'placeholder_json'),
      'missing SQLite column filevora_contents.placeholder_json',
    );
    return;
  }
  if (dialect === 'postgres') {
    const row = await sql.get<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name = 'filevora_contents'
         AND column_name = 'placeholder_json'`,
    );
    assert.ok(
      row,
      'missing PostgreSQL column filevora_contents.placeholder_json',
    );
    return;
  }
  const row = await sql.get<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = DATABASE()
       AND table_name = 'filevora_contents'
       AND column_name = 'placeholder_json'
     LIMIT 1`,
  );
  assert.ok(row, 'missing MySQL column filevora_contents.placeholder_json');
}

/** 1.10.0 folders table, parent index, and display_name backfill (ADR 0042). */
async function assertFolderSchema(
  sql: Sql,
  dialect: HostDialect,
): Promise<void> {
  if (dialect === 'sqlite') {
    const table = await sql.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
      ['filevora_folders'],
    );
    assert.ok(table, 'missing SQLite table filevora_folders');
  } else if (dialect === 'postgres') {
    const table = await sql.get<{ tablename: string }>(
      `SELECT tablename FROM pg_tables
       WHERE schemaname = current_schema() AND tablename = ?`,
      ['filevora_folders'],
    );
    assert.ok(table, 'missing PostgreSQL table filevora_folders');
  } else {
    const table = await sql.get<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = DATABASE() AND table_name = ?
       LIMIT 1`,
      ['filevora_folders'],
    );
    assert.ok(table, 'missing MySQL table filevora_folders');
  }

  for (const [indexName, tableName] of [
    ['filevora_folders_tenant_parent', 'filevora_folders'],
    ['filevora_assets_tenant_parent', 'filevora_assets'],
  ] as const) {
    if (dialect === 'sqlite') {
      const row = await sql.get<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?`,
        [indexName],
      );
      assert.ok(row, `missing SQLite index ${indexName}`);
    } else if (dialect === 'postgres') {
      const row = await sql.get<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes
         WHERE schemaname = current_schema() AND indexname = ?`,
        [indexName],
      );
      assert.ok(row, `missing PostgreSQL index ${indexName}`);
    } else {
      const row = await sql.get<{ index_name: string }>(
        `SELECT index_name FROM information_schema.statistics
         WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?
         LIMIT 1`,
        [tableName, indexName],
      );
      assert.ok(row, `missing MySQL index ${indexName}`);
    }
  }

  for (const asset of FIXTURE.seed.assets) {
    const row = await sql.get<{
      parent_id: string | null;
      display_name: string | null;
      original_name: string;
      original_object_key: string | null;
    }>(
      `SELECT parent_id, display_name, original_name, original_object_key
       FROM filevora_assets WHERE id = ?`,
      [asset.id],
    );
    assert.ok(row, `asset ${asset.id} missing after migrate`);
    assert.equal(row.parent_id, null, `${asset.id} parent_id`);
    assert.equal(row.display_name, asset.id, `${asset.id} display_name`);
    assert.equal(
      row.original_name,
      asset.original_name,
      `${asset.id} original_name`,
    );
    assert.equal(
      row.original_object_key,
      asset.original_object_key,
      `${asset.id} original_object_key`,
    );
  }
}

/** 1.13.0 focus_json is nullable and leaves the seeded asset columns alone. */
async function assertFocusJsonColumn(sql: Sql): Promise<void> {
  for (const asset of FIXTURE.seed.assets) {
    const row = await sql.get<{
      focus_json: string | null;
      description_subject_json: string | null;
      original_name: string;
      bytes: number | string;
      checksum: string | null;
      original_object_key: string | null;
      metadata_json: string;
    }>(
      `SELECT focus_json, description_subject_json, original_name, bytes, checksum,
              original_object_key, metadata_json
       FROM filevora_assets WHERE id = ?`,
      [asset.id],
    );
    assert.ok(row, `asset ${asset.id} missing focus_json row`);
    assert.equal(row.focus_json, null, `${asset.id} focus_json`);
    assert.equal(
      row.description_subject_json,
      null,
      `${asset.id} description_subject_json`,
    );
    assert.equal(row.original_name, asset.original_name);
    assert.equal(Number(row.bytes), asset.bytes);
    assert.equal(row.checksum, asset.checksum);
    assert.equal(row.original_object_key, asset.original_object_key);
    assert.equal(row.metadata_json, asset.metadata_json);
  }
}

/**
 * Two root folders share a null parent. Postgres treats NULLs as distinct in
 * a UNIQUE index, so the service lock must still reject the second name.
 */
async function assertRootSiblingFolderName(options: {
  dialect: HostDialect;
  databaseUrl: string;
  schema?: string;
}): Promise<void> {
  const { dialect, databaseUrl, schema } = options;
  const dir = mkdtempSync(
    path.join(tmpdir(), `filevora-upgrade-folders-${dialect}-`),
  );
  const stack = await startLocalStack(dir, {
    defaults: { folders: true },
    database: {
      url: databaseUrl,
      ...(schema ? { schema } : {}),
      autoMigrate: false,
    },
  });
  const ctx = {
    principal: {
      id: FIXTURE.seed.principalId,
      tenantId: FIXTURE.seed.tenantId,
    },
  };
  try {
    const first = await stack.files.createFolder({ name: 'Docs' }, ctx);
    assert.equal(first.parentId, null);
    assert.equal(first.name, 'Docs');
    await assert.rejects(
      stack.files.createFolder({ name: 'Docs' }, ctx),
      (error: unknown) => {
        assert.ok(isFileSdkError(error));
        assert.equal(error.code, 'FOLDER_NAME_TAKEN');
        return true;
      },
    );
    const roots = await stack.files.listFolders({ parent: 'root' }, ctx);
    assert.deepEqual(
      roots.items.map((item) => item.id),
      [first.id],
    );
    assert.equal(roots.items[0]?.parentId, null);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 1.8.0 bulk runs and archives tables (ADR 0040). */
async function assertBulkArchiveSchema(
  sql: Sql,
  dialect: HostDialect,
): Promise<void> {
  for (const table of ['filevora_bulk_runs', 'filevora_archives'] as const) {
    if (dialect === 'sqlite') {
      const row = await sql.get<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
        [table],
      );
      assert.ok(row, `missing SQLite table ${table}`);
    } else if (dialect === 'postgres') {
      const row = await sql.get<{ tablename: string }>(
        `SELECT tablename FROM pg_tables
         WHERE schemaname = current_schema() AND tablename = ?`,
        [table],
      );
      assert.ok(row, `missing PostgreSQL table ${table}`);
    } else {
      const row = await sql.get<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = DATABASE() AND table_name = ?
         LIMIT 1`,
        [table],
      );
      assert.ok(row, `missing MySQL table ${table}`);
    }
  }

  const idemIndex = 'filevora_bulk_runs_idem';
  const archiveIndex = 'filevora_archives_tenant_status';
  for (const [indexName, tableName] of [
    [idemIndex, 'filevora_bulk_runs'],
    [archiveIndex, 'filevora_archives'],
  ] as const) {
    if (dialect === 'sqlite') {
      const row = await sql.get<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?`,
        [indexName],
      );
      assert.ok(row, `missing SQLite index ${indexName}`);
    } else if (dialect === 'postgres') {
      const row = await sql.get<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes
         WHERE schemaname = current_schema() AND indexname = ?`,
        [indexName],
      );
      assert.ok(row, `missing PostgreSQL index ${indexName}`);
    } else {
      const row = await sql.get<{ index_name: string }>(
        `SELECT index_name FROM information_schema.statistics
         WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?
         LIMIT 1`,
        [tableName, indexName],
      );
      assert.ok(row, `missing MySQL index ${indexName}`);
    }
  }
}

/** 1.4.0 nullable `filevora_asset_versions.metadata_json` (experimental HLS details). */
async function assertVersionMetadataColumn(sql: Sql): Promise<void> {
  const versionId = 'ver_05x_photo_01_thumb';
  const before = await sql.get<{ metadata_json: string | null }>(
    'SELECT metadata_json FROM filevora_asset_versions WHERE id = ?',
    [versionId],
  );
  assert.ok(before, 'seeded version row missing after migrate');
  assert.equal(before.metadata_json, null);
  const value = JSON.stringify({ hls: { packageId: 'hlp_upgrade_probe' } });
  await sql.run(
    'UPDATE filevora_asset_versions SET metadata_json = ? WHERE id = ?',
    [value, versionId],
  );
  const written = await sql.get<{ metadata_json: string | null }>(
    'SELECT metadata_json FROM filevora_asset_versions WHERE id = ?',
    [versionId],
  );
  assert.equal(written?.metadata_json, value);
  await sql.run(
    'UPDATE filevora_asset_versions SET metadata_json = NULL WHERE id = ?',
    [versionId],
  );
}

async function assertGraceMigratedToTrash(sql: Sql): Promise<{
  grace: TrashMigrationRow;
  tombstone: TrashMigrationRow;
}> {
  const grace = await sql.get<TrashMigrationRow>(
    `SELECT id, deleted_at, grace_until, original_object_key,
            trashed_at, purge_after, trash_reason, trashed_by
     FROM filevora_assets WHERE id = ?`,
    ['file_05x_grace_03'],
  );
  assert.ok(grace, 'grace fixture asset missing after migrate');
  assert.equal(grace.deleted_at, null);
  assert.equal(grace.trashed_at, '2026-05-01T00:00:00.000Z');
  assert.equal(grace.purge_after, '2026-05-08T00:00:00.000Z');
  assert.equal(grace.trash_reason, 'retention');
  assert.equal(grace.trashed_by, null);
  assert.equal(
    grace.original_object_key,
    'tenant_hash_05x/file_05x_grace_03_original.txt',
  );
  assert.equal(grace.grace_until, '2026-05-08T00:00:00.000Z');

  const tombstone = await sql.get<TrashMigrationRow>(
    `SELECT id, deleted_at, grace_until, original_object_key,
            trashed_at, purge_after, trash_reason, trashed_by
     FROM filevora_assets WHERE id = ?`,
    ['file_05x_tombstone_04'],
  );
  assert.ok(tombstone, 'tombstone fixture asset missing after migrate');
  assert.equal(tombstone.deleted_at, '2026-04-01T00:00:00.000Z');
  assert.equal(tombstone.grace_until, '2026-04-08T00:00:00.000Z');
  assert.equal(tombstone.original_object_key, null);
  assert.equal(tombstone.trashed_at, null);
  assert.equal(tombstone.purge_after, null);
  assert.equal(tombstone.trash_reason, null);
  assert.equal(tombstone.trashed_by, null);

  return { grace, tombstone };
}

async function verifyUpgrade(options: {
  dialect: HostDialect;
  databaseUrl: string;
  schema?: string;
  openRawSql: () => Promise<Sql>;
}): Promise<void> {
  const { dialect, databaseUrl, schema, openRawSql } = options;
  const principal = {
    id: FIXTURE.seed.principalId,
    tenantId: FIXTURE.seed.tenantId,
  };

  // 1. Initialize database strictly with the static 0.5.x DDL and seeded rows.
  const seedSql = await openRawSql();
  try {
    await seed05xDatabase(seedSql, dialect);
  } finally {
    await seedSql.close();
  }

  // 2. Run `filevora migrate` against the 0.5.x database.
  await runMigrateCli(databaseUrl, dialect, schema);

  // 3. Verify every seeded row across all 5 tables is readable via the current SDK.
  const dir = mkdtempSync(path.join(tmpdir(), `filevora-upgrade-${dialect}-`));
  const gemini = createMockGemini();
  const stack = await startLocalStack(dir, {
    database: {
      url: databaseUrl,
      ...(schema ? { schema } : {}),
      autoMigrate: false,
    },
    descriptions: {
      apiKey: 'test-key',
      fetchImpl: gemini.fetchImpl,
    },
  });
  try {
    const { files } = stack;

    // filevora_assets + filevora_asset_versions + filevora_asset_tags + filevora_asset_favorites
    const photo = await files.get('file_05x_photo_01', { principal });
    assert.equal(photo.id, 'file_05x_photo_01');
    assert.equal(photo.originalName, 'sunset-beach.jpg');
    assert.equal(photo.detectedMime, 'image/jpeg');
    assert.equal(photo.bytes, 245760);
    assert.equal(photo.visibility, 'public');
    assert.equal(photo.pinned, true);
    assert.deepEqual(photo.metadata, { album: 'summer-2026', camera: 'fuji' });
    assert.equal(photo.description?.short, 'Golden beach sunset over calm sea');
    assert.equal(
      photo.description?.long,
      'A wide golden sunset over a calm Mediterranean beach with warm reflections on the sea.',
    );
    assert.equal(photo.description?.status, 'done');
    assert.equal(photo.favorited, true);
    assert.equal(photo.parentId, null);
    assert.equal(photo.displayName, photo.id);
    assert.equal(photo.focus, undefined);

    // Versions on asset 1
    assert.equal(photo.variants.length, 2);
    const thumb = photo.variants.find((v) => v.name === 'thumbnail');
    const card = photo.variants.find((v) => v.name === 'card');
    assert.ok(thumb, 'thumbnail version preserved');
    assert.equal(thumb.id, 'ver_05x_photo_01_thumb');
    assert.equal(thumb.width, 320);
    assert.equal(thumb.height, 240);
    assert.equal(thumb.bytes, 12345);
    assert.equal(thumb.mimeType, 'image/webp');
    assert.equal(thumb.status, 'ready');
    assert.ok(card, 'card version preserved');
    assert.equal(card.id, 'ver_05x_photo_01_card');
    assert.equal(card.width, 800);
    assert.equal(card.height, 600);

    // Tags on asset 1 (manual + ai tags)
    assert.deepEqual(
      photo.tags
        .map((t) => ({ tag: t.tag, category: t.category }))
        .sort((a, b) => a.tag.localeCompare(b.tag)),
      [
        { tag: 'sunset', category: 'subject' },
        { tag: 'vacation', category: 'custom' },
      ],
    );

    // Asset 2 (document with text_content, preview version, manual tag, not favorited)
    const doc = await files.get('file_05x_doc_02', { principal });
    assert.equal(doc.id, 'file_05x_doc_02');
    assert.equal(doc.originalName, 'invoice-2026-q1.pdf');
    assert.equal(doc.detectedMime, 'application/pdf');
    assert.equal(doc.visibility, 'private');
    assert.equal(doc.pinned, false);
    assert.deepEqual(doc.metadata, { department: 'finance', quarter: 'Q1' });
    assert.equal(
      doc.textContent,
      'Quarterly invoice for consulting services. Total due: 4,200 EUR.',
    );
    assert.equal(doc.favorited, false);
    assert.equal(doc.parentId, null);
    assert.equal(doc.displayName, doc.id);
    assert.equal(doc.variants.length, 1);
    assert.equal(doc.variants[0]?.name, 'preview');
    assert.equal(doc.variants[0]?.id, 'ver_05x_doc_02_preview');
    assert.deepEqual(
      doc.tags.map((t) => ({ tag: t.tag, category: t.category })),
      [{ tag: 'invoice', category: 'purpose' }],
    );

    // List queries exercising tags and favorites tables.
    // Migrated grace row is trashed (invisible by default); tombstone stays hidden.
    const allAssets = await files.list({}, { principal });
    const listedIds = allAssets.items.map((item) => item.id).sort();
    assert.deepEqual(listedIds, ['file_05x_doc_02', 'file_05x_photo_01']);
    for (const item of allAssets.items) {
      assert.equal(item.parentId, null);
      assert.equal(item.displayName, item.id);
    }
    const trashOnly = await files.list({ trashed: 'only' }, { principal });
    assert.ok(trashOnly.items.some((item) => item.id === 'file_05x_grace_03'));
    assert.equal(
      trashOnly.items.find((item) => item.id === 'file_05x_grace_03')
        ?.trashReason,
      'retention',
    );

    const favorited = await files.list({ favorited: true }, { principal });
    assert.deepEqual(
      favorited.items.map((item) => item.id),
      ['file_05x_photo_01'],
    );

    const tagged = await files.list({ tag: 'custom:vacation' }, { principal });
    assert.deepEqual(
      tagged.items.map((item) => item.id),
      ['file_05x_photo_01'],
    );

    // filevora_asset_embeddings via semanticSearch
    const search = await files.semanticSearch(
      { query: 'beach sunset', minScore: 0.4 },
      { principal },
    );
    assert.ok(search.items.length >= 1, 'semantic search returned hits');
    assert.equal(search.items[0]?.file.id, 'file_05x_photo_01');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }

  // 4. Grace → trash data migration: restorable trash row; purged tombstone untouched.
  //    Also confirm 1.2.0 usage indexes, 1.3.0 jobs/events tables, and the 1.7.0
  //    content tables on the upgrade path. Existing rows stay content_id null.
  const trashSql = await openRawSql();
  let trashSnapshot: {
    grace: TrashMigrationRow;
    tombstone: TrashMigrationRow;
  };
  try {
    await assertUsageIndexes(trashSql, dialect);
    await assertJobsEventsTables(trashSql, dialect);
    await assertVersionMetadataColumn(trashSql);
    await assertContentDedupSchema(trashSql, dialect);
    await assertPlaceholderContentColumn(trashSql, dialect);
    await assertBulkArchiveSchema(trashSql, dialect);
    await assertFolderSchema(trashSql, dialect);
    await assertFocusJsonColumn(trashSql);
    trashSnapshot = await assertGraceMigratedToTrash(trashSql);
    // Fixture purge_after is in the past; bump it so restore is allowed.
    await trashSql.run(
      'UPDATE filevora_assets SET purge_after = ? WHERE id = ?',
      [new Date(Date.now() + 86_400_000).toISOString(), 'file_05x_grace_03'],
    );
  } finally {
    await trashSql.close();
  }

  const restoreDir = mkdtempSync(
    path.join(tmpdir(), `filevora-upgrade-restore-${dialect}-`),
  );
  const restoreStack = await startLocalStack(restoreDir, {
    database: {
      url: databaseUrl,
      ...(schema ? { schema } : {}),
      autoMigrate: false,
    },
  });
  try {
    const restored = await restoreStack.files.restore('file_05x_grace_03', {
      principal,
    });
    assert.equal(restored.trashedAt, null);
    assert.equal(restored.id, 'file_05x_grace_03');
    // Put it back into trash so remigrate assertions still see a trash row shape.
    await restoreStack.files.trash('file_05x_grace_03', { principal });
    const reTrashSql = await openRawSql();
    try {
      await reTrashSql.run(
        `UPDATE filevora_assets
         SET trashed_at = ?, purge_after = ?, trash_reason = ?, trashed_by = NULL
         WHERE id = ?`,
        [
          trashSnapshot.grace.trashed_at,
          trashSnapshot.grace.purge_after,
          'retention',
          'file_05x_grace_03',
        ],
      );
      trashSnapshot = await assertGraceMigratedToTrash(reTrashSql);
    } finally {
      await reTrashSql.close();
    }
  } finally {
    await restoreStack.files.close();
    await restoreStack.closeEmulator();
    rmSync(restoreDir, { recursive: true, force: true });
  }

  // 5. Rerunning `filevora migrate` must be a clean no-op with identical row counts
  //    and unchanged trash conversion.
  const beforeSql = await openRawSql();
  let countsBefore: Record<string, number>;
  try {
    countsBefore = await countTableRows(beforeSql);
  } finally {
    await beforeSql.close();
  }

  await runMigrateCli(databaseUrl, dialect, schema);

  const afterSql = await openRawSql();
  try {
    const countsAfter = await countTableRows(afterSql);
    assert.deepEqual(countsAfter, countsBefore);
    assert.deepEqual(countsAfter, {
      filevora_assets: FIXTURE.seed.assets.length,
      filevora_asset_versions: FIXTURE.seed.versions.length,
      filevora_asset_tags: FIXTURE.seed.tags.length,
      filevora_asset_favorites: FIXTURE.seed.favorites.length,
      filevora_asset_embeddings: FIXTURE.seed.embeddings.length,
    });
    const afterTrash = await assertGraceMigratedToTrash(afterSql);
    assert.deepEqual(afterTrash, trashSnapshot);
    await assertContentDedupSchema(afterSql, dialect);
    await assertPlaceholderContentColumn(afterSql, dialect);
    await assertBulkArchiveSchema(afterSql, dialect);
    await assertFolderSchema(afterSql, dialect);
    await assertFocusJsonColumn(afterSql);
  } finally {
    await afterSql.close();
  }

  await assertRootSiblingFolderName({ dialect, databaseUrl, schema });
}

export { verifyUpgrade };
