import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  encodeEventCursor,
  insertEventRow,
  listEventRows,
} from '../dist/events/outbox.js';
import { openBackend } from '../dist/metadata/backend.js';
import { resolveConfig } from '../dist/config/load.js';
import type { ResolvedConfig } from '../dist/config/load.js';
import type { FilesOptions } from '../dist/config/schema.js';
import type { Sql } from '../dist/metadata/sqlite.js';
import { openMysql } from '../dist/metadata/mysql-sql.js';
import { openPostgres } from '../dist/metadata/postgres-sql.js';

async function assertCursorExactOnce(
  sql: Sql,
  tenantId: string,
  writers: number,
) {
  await Promise.all(
    Array.from({ length: writers }, (_, i) =>
      insertEventRow(sql, {
        tenantId,
        fileId: `file_${i}`,
        type: 'upload.completed',
        payload: {
          schemaVersion: 1,
          event: 'upload.completed',
          index: i,
        },
        actor: 'system',
      }),
    ),
  );

  const seen = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const page = await listEventRows(sql, {
      tenantId,
      retentionDays: 7,
      settleWindowMs: 0,
      ...(after ? { after } : {}),
      limit: 7,
    });
    for (const event of page.events) {
      assert.equal(seen.has(event.id), false, `duplicate ${event.id}`);
      seen.add(event.id);
    }
    if (!page.nextCursor) {
      if (page.events.length > 0) {
        const last = page.events[page.events.length - 1]!;
        after = encodeEventCursor(last.createdAt, last.id);
        const empty = await listEventRows(sql, {
          tenantId,
          retentionDays: 7,
          settleWindowMs: 0,
          after,
          limit: 7,
        });
        assert.equal(empty.events.length, 0);
      }
      break;
    }
    after = page.nextCursor;
  }
  assert.equal(seen.size, writers);
}

function baseConfig(
  database: NonNullable<FilesOptions['database']>,
): ResolvedConfig {
  return resolveConfig(
    {
      env: 'test',
      database,
      queue: { redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:16379' },
      storage: {
        s3: {
          endpoint: 'http://127.0.0.1:9',
          region: 'us-east-1',
          bucket: 't',
          accessKeyId: 'x',
          secretAccessKey: 'y',
          forcePathStyle: true,
        },
      },
    },
    {},
  );
}

test('cursor polling under concurrent writers sees every event once (sqlite)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-conc-'));
  const dbPath = path.join(dir, 'meta.sqlite');
  const config = baseConfig({ url: `sqlite://${dbPath}` });
  const sql = await openBackend(config);
  try {
    await assertCursorExactOnce(sql, 'tenant-cursor-sqlite', 20);
  } finally {
    await sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cursor polling under concurrent writers sees every event once (postgres)', async (t) => {
  const url = process.env.FILEVORA_POSTGRES_URL;
  if (!url) {
    t.skip('FILEVORA_POSTGRES_URL is not set');
    return;
  }
  const schema = `filevora_events_cursor_${Date.now()}_${process.pid}`;
  const config = baseConfig({ url, schema });
  const sql = await openBackend(config);
  try {
    await assertCursorExactOnce(sql, 'tenant-cursor-pg', 20);
  } finally {
    await sql.close();
    const cleanup = await openPostgres(url, 'public');
    try {
      await cleanup.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await cleanup.close();
    }
  }
});

test('cursor polling under concurrent writers sees every event once (mysql)', async (t) => {
  const baseUrl = process.env.FILEVORA_MYSQL_URL;
  if (!baseUrl) {
    t.skip('FILEVORA_MYSQL_URL is not set');
    return;
  }
  const dbName = `filevora_events_cursor_${Date.now()}_${process.pid}`;
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${dbName}`;
  const isolatedUrl = parsed.toString();
  const admin = await openMysql(baseUrl);
  try {
    await admin.exec(`CREATE DATABASE \`${dbName}\``);
  } finally {
    await admin.close();
  }
  const config = baseConfig({ url: isolatedUrl });
  const sql = await openBackend(config);
  try {
    await assertCursorExactOnce(sql, 'tenant-cursor-mysql', 20);
  } finally {
    await sql.close();
    const cleanup = await openMysql(baseUrl);
    try {
      await cleanup.exec(`DROP DATABASE IF EXISTS \`${dbName}\``);
    } finally {
      await cleanup.close();
    }
  }
});
