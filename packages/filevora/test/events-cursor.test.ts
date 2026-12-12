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

test('cursor polling under concurrent writers sees every event once', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-conc-'));
  const dbPath = path.join(dir, 'meta.sqlite');
  const config = resolveConfig(
    {
      env: 'test',
      database: { url: `sqlite://${dbPath}` },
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
  const sql = await openBackend(config);
  try {
    const tenantId = 'tenant-cursor';
    const writers = 20;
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
          // Final empty poll to confirm end.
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
  } finally {
    await sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
