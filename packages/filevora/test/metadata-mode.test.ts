import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileSdkError } from '../dist/errors/error.js';
import { resolveConfig, supportedDatabases } from '../dist/config/load.js';
import { runCli } from '../dist/cli/main.js';
import { startLocalStack, TEST_REDIS_URL } from './local-stack.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('config requires database, Redis, and S3 bucket', () => {
  assert.throws(
    () => resolveConfig({}),
    (error: unknown) =>
      error instanceof FileSdkError &&
      error.code === 'INVALID_CONFIG' &&
      error.message.includes('FILEVORA_DATABASE_URL'),
  );
  assert.throws(
    () =>
      resolveConfig({
        database: { url: 'sqlite:///tmp/host.sqlite' },
        storage: { s3: { bucket: 'b' } },
      }),
    (error: unknown) =>
      error instanceof FileSdkError &&
      error.code === 'INVALID_CONFIG' &&
      error.message.includes('REDIS_URL'),
  );
  assert.throws(
    () =>
      resolveConfig({
        database: { url: 'sqlite:///tmp/host.sqlite' },
        queue: { redisUrl: TEST_REDIS_URL },
      }),
    (error: unknown) =>
      error instanceof FileSdkError &&
      error.code === 'INVALID_CONFIG' &&
      error.message.includes('bucket'),
  );
  assert.throws(
    () =>
      resolveConfig({
        database: { url: 'sqlite:///tmp/host.sqlite' },
        storage: { driver: 'filesystem', root: '/tmp' },
        queue: { redisUrl: TEST_REDIS_URL },
      } as unknown as Parameters<typeof resolveConfig>[0]),
    (error: unknown) =>
      error instanceof FileSdkError &&
      error.code === 'INVALID_CONFIG' &&
      error.message.length > 0,
  );
});

test('database URL selects the driver', () => {
  assert.equal(
    resolveConfig(
      {
        storage: { s3: { bucket: 'b' } },
        queue: { redisUrl: TEST_REDIS_URL },
      },
      { FILEVORA_DATABASE_URL: 'postgres://u:p@db/app' },
    ).database.driver,
    'postgres',
  );
  assert.equal(
    resolveConfig(
      {
        storage: { s3: { bucket: 'b' } },
        queue: { redisUrl: TEST_REDIS_URL },
      },
      { FILEVORA_DATABASE_URL: 'postgresql://u:p@db/app' },
    ).database.driver,
    'postgres',
  );
  assert.equal(
    resolveConfig(
      {
        storage: { s3: { bucket: 'b' } },
        queue: { redisUrl: TEST_REDIS_URL },
      },
      { FILEVORA_DATABASE_URL: 'mysql://u:p@db/app' },
    ).database.driver,
    'mysql',
  );
  const sqlite = resolveConfig(
    {
      storage: { s3: { bucket: 'b' } },
      queue: { redisUrl: TEST_REDIS_URL },
    },
    { FILEVORA_DATABASE_URL: 'sqlite:///tmp/host.sqlite' },
  );
  assert.equal(sqlite.database.driver, 'sqlite');
  assert.equal(sqlite.database.filename, '/tmp/host.sqlite');
  // Every SQLite spelling names the same file. A single-slash `sqlite:/abs`
  // used to be read as the relative path `sqlite:/abs` (a stray directory
  // tree under the working directory).
  for (const [url, filename] of [
    ['sqlite:/tmp/host.sqlite', '/tmp/host.sqlite'],
    ['SQLITE:/tmp/host.sqlite', '/tmp/host.sqlite'],
    ['sqlite:data/host.sqlite', 'data/host.sqlite'],
    ['sqlite://data/host.sqlite', 'data/host.sqlite'],
    ['file:///tmp/host.sqlite', '/tmp/host.sqlite'],
    ['file:/tmp/host.sqlite', '/tmp/host.sqlite'],
    ['/tmp/host.sqlite', '/tmp/host.sqlite'],
    ['./host.sqlite', './host.sqlite'],
  ] as const) {
    const resolved = resolveConfig(
      {
        storage: { s3: { bucket: 'b' } },
        queue: { redisUrl: TEST_REDIS_URL },
      },
      { FILEVORA_DATABASE_URL: url },
    );
    assert.equal(resolved.database.driver, 'sqlite', url);
    assert.equal(resolved.database.filename, filename, url);
  }
  assert.throws(
    () =>
      resolveConfig(
        {
          storage: { s3: { bucket: 'b' } },
          queue: { redisUrl: TEST_REDIS_URL },
        },
        { FILEVORA_DATABASE_URL: 'mongodb://localhost/db' },
      ),
    (error: unknown) =>
      error instanceof FileSdkError &&
      error.message.includes('PostgreSQL') &&
      error.message.includes('MySQL') &&
      error.message.includes('SQLite') &&
      supportedDatabases().includes('SQLite'),
  );
});

test('stored database lists ids from the host database', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-stored-'));
  const stack = await startLocalStack(dir, {
    defaults: { allowedMimeTypes: ['image/png'] },
  });
  try {
    const session = await stack.files.createUpload(
      { filename: 'dot.png', mimeType: 'image/png', bytes: PNG.byteLength },
      { principal },
    );
    await stack.files.writePart(session.id, 1, PNG, { principal });
    const file = await stack.files.completeUpload(
      session.id,
      {},
      { principal },
    );
    const page = await stack.files.list({ kind: 'image' }, { principal });
    assert.equal(page.items[0]?.id, file.id);
    const ids = await stack.files.listFileIds({}, { principal });
    assert.deepEqual(ids.fileIds, [file.id]);
    const database = path.join(dir, 'meta.sqlite');
    const db = new DatabaseSync(database);
    db.prepare(
      `INSERT INTO filevora_asset_versions
        (id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, checksum, status)
       VALUES ('ver_thumb', ?, 'thumbnail', 'preset', 1, 'objects/thumb', 'image/webp', 12, 'abc', 'ready')`,
    ).run(file.id);
    db.close();
    await stack.files.delete(file.id, { principal });
    const after = new DatabaseSync(database);
    const version = after
      .prepare('SELECT status FROM filevora_asset_versions WHERE file_id = ?')
      .get(file.id) as { status: string };
    after.close();
    assert.equal(version.status, 'deleted');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migrate refuses to run without a database URL', async () => {
  const lines: string[] = [];
  const code = await runCli(
    ['migrate', '--json'],
    { FILEVORA_ENV: 'test' },
    { stdout: (line) => lines.push(line), stderr: () => undefined },
  );
  assert.equal(code, 1);
  assert.match(lines.join(''), /INVALID_CONFIG|FILEVORA_DATABASE_URL/);
});
