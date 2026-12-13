import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFilesHandler } from '../dist/http/index.js';
import { encodeEventCursor, insertEventRow } from '../dist/events/outbox.js';
import { isFileSdkError } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './usage-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-events-more' };

type Sql = {
  get: <T>(s: string, p?: unknown[]) => Promise<T | undefined>;
  transaction: <T>(fn: () => Promise<T>) => Promise<T>;
};

async function dbOf(files: unknown): Promise<Sql> {
  return (files as { db: () => Promise<Sql> }).db();
}

test('outbox insert rolls back with the surrounding transaction', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-tx-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const sql = await dbOf(stack.files);
    const id = 'evt_rollback_probe';
    await assert.rejects(
      sql.transaction(async () => {
        await insertEventRow(sql as never, {
          id,
          tenantId: principal.tenantId,
          fileId: 'file_tx',
          type: 'upload.completed',
          payload: { schemaVersion: 1, event: 'upload.completed' },
          actor: 'system',
        });
        throw new Error('force rollback');
      }),
    );
    const gone = await sql.get<{ id: string }>(
      `SELECT id FROM filevora_events WHERE id = ?`,
      [id],
    );
    assert.equal(gone, undefined);

    await sql.transaction(async () => {
      await insertEventRow(sql as never, {
        id,
        tenantId: principal.tenantId,
        fileId: 'file_tx',
        type: 'upload.completed',
        payload: { schemaVersion: 1, event: 'upload.completed' },
        actor: 'system',
      });
    });
    const kept = await sql.get<{ id: string }>(
      `SELECT id FROM filevora_events WHERE id = ?`,
      [id],
    );
    assert.equal(kept?.id, id);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit.* events are readable via listEvents', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-audit-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    trash: { enabled: true, retentionDays: 30 },
  });
  try {
    const file = await uploadPng(stack.files, principal, {
      filename: 'pic.png',
    });
    await stack.files.trash(file.id, { principal });
    const page = await stack.files.listEvents(
      { principal },
      { fileId: file.id, types: ['audit.file.trash'] },
    );
    assert.ok(page.events.length >= 1);
    assert.equal(page.events[0]!.actor, principal.id);
    assert.equal(page.events[0]!.type, 'audit.file.trash');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('long poll waits up to waitMs and returns empty when quiet', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-wait-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    events: { maxWaitSeconds: 30 },
  });
  try {
    const started = Date.now();
    const page = await stack.files.listEvents(
      { principal: { id: 'user-quiet', tenantId: 'tenant-quiet' } },
      { waitMs: 400, limit: 10 },
    );
    const elapsed = Date.now() - started;
    assert.equal(page.events.length, 0);
    assert.ok(elapsed >= 350, `expected wait >= 350ms, got ${elapsed}`);
    assert.ok(elapsed < 2500, `expected wait < 2500ms, got ${elapsed}`);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('watchEvents resumes without gaps or duplicates', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-watch-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const sql = await dbOf(stack.files);
    for (let i = 0; i < 5; i += 1) {
      await insertEventRow(sql as never, {
        tenantId: principal.tenantId,
        fileId: `file_${i}`,
        type: 'upload.completed',
        payload: { schemaVersion: 1, event: 'upload.completed', index: i },
        actor: 'system',
      });
    }
    const first: string[] = [];
    const ac = new AbortController();
    for await (const event of stack.files.watchEvents(
      { principal },
      { intervalMs: 50, signal: ac.signal },
    )) {
      first.push(event.id);
      if (first.length >= 3) {
        ac.abort();
        break;
      }
    }
    assert.equal(first.length, 3);
    const last = await sql.get<{ created_at: string }>(
      `SELECT created_at FROM filevora_events WHERE id = ?`,
      [first[2]!],
    );
    assert.ok(last);
    const after = encodeEventCursor(last.created_at, first[2]!);
    const rest: string[] = [];
    const ac2 = new AbortController();
    for await (const event of stack.files.watchEvents(
      { principal },
      { after, intervalMs: 50, signal: ac2.signal },
    )) {
      rest.push(event.id);
      if (rest.length >= 2) {
        ac2.abort();
        break;
      }
    }
    assert.equal(rest.length, 2);
    assert.equal(new Set([...first, ...rest]).size, 5);
    assert.equal(
      rest.some((id) => first.includes(id)),
      false,
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('replayEvents rejects loopback when disallowed; replays when allowed', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-replay-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    publicBaseUrl: 'http://127.0.0.1:5173',
    webhooks: { allowLoopback: false },
  });
  try {
    await assert.rejects(
      () =>
        stack.files.replayEvents(
          { principal },
          {
            to: 'http://127.0.0.1:9/hooks',
            after: encodeEventCursor(new Date().toISOString(), 'evt_none'),
            secret: 'whsec_replay',
          },
        ),
      (error: unknown) =>
        isFileSdkError(error) && error.code === 'WEBHOOK_REJECTED',
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }

  const dir2 = mkdtempSync(path.join(tmpdir(), 'filevora-events-replay2-'));
  const stack2 = await startLocalStack(dir2, {
    processing: { mode: 'sync', spawn: 'never' },
    publicBaseUrl: 'http://127.0.0.1:5173',
    webhooks: { allowLoopback: true },
  });
  try {
    const file = await uploadPng(stack2.files, principal, {
      filename: 'pic.png',
      preset: 'thumbnail',
    });
    const events = await stack2.files.listEvents(
      { principal },
      { fileId: file.id, types: ['upload.completed'] },
    );
    assert.ok(events.events.length >= 1);
    const first = events.events[0]!;
    const before = encodeEventCursor(first.createdAt, 'a');
    const report = await stack2.files.replayEvents(
      { principal },
      {
        to: 'http://127.0.0.1:9/hooks',
        after: before,
        secret: 'whsec_replay',
        types: ['upload.completed'],
        limit: 10,
      },
    );
    assert.ok(report.replayed >= 1);
    const jobs = await stack2.files.listJobs(
      { principal },
      { fileId: file.id, type: 'webhook' },
    );
    assert.ok(jobs.items.length >= 1);
  } finally {
    await stack2.files.close();
    await stack2.closeEmulator();
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('HTTP GET /events returns 410 for expired cursor', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-410-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const handler = createFilesHandler({
      files: stack.files,
      authenticate: async () => principal,
      authorize: async () => true,
      policy: async () => ({}),
    });
    const after = encodeEventCursor('2000-01-01T00:00:00.000Z', 'evt_old');
    const res = await handler(
      new Request(
        `http://localhost/events?after=${encodeURIComponent(after)}`,
        { method: 'GET' },
      ),
    );
    assert.equal(res.status, 410);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, 'EVENTS_CURSOR_EXPIRED');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('long poll returns early when an event arrives', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-wake-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    events: { maxWaitSeconds: 30 },
  });
  try {
    const sql = await dbOf(stack.files);
    const tenant = { id: 'user-wake', tenantId: 'tenant-wake' };
    const started = Date.now();
    const pending = stack.files.listEvents(
      { principal: tenant },
      { waitMs: 10_000, limit: 10 },
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    const written = await insertEventRow(sql as never, {
      tenantId: tenant.tenantId,
      fileId: 'file_wake',
      type: 'upload.completed',
      payload: { schemaVersion: 1, event: 'upload.completed' },
      redisUrl: stack.files.config.queue.redisUrl,
    });
    const page = await pending;
    const elapsed = Date.now() - started;
    assert.deepEqual(
      page.events.map((e) => e.id),
      [written.id],
    );
    assert.ok(elapsed < 3_000, `expected an early return, got ${elapsed}ms`);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('long poll wait is capped by events.maxWaitSeconds', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-cap-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    events: { maxWaitSeconds: 1 },
  });
  try {
    const handler = createFilesHandler({
      files: stack.files,
      authenticate: async () => ({ id: 'user-cap', tenantId: 'tenant-cap' }),
      authorize: async () => true,
      policy: async () => ({}),
    });
    const started = Date.now();
    const res = await handler(
      new Request('http://localhost/events?wait=30', { method: 'GET' }),
    );
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    const body = (await res.json()) as { events: unknown[] };
    assert.equal(body.events.length, 0);
    assert.ok(elapsed >= 900, `expected ~1s wait, got ${elapsed}ms`);
    assert.ok(elapsed < 3_000, `wait was not capped: ${elapsed}ms`);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('events replay re-sends logged events with fresh signed URLs and the same eventId', async () => {
  const { createServer } = await import('node:http');
  const { runWorker } = await import('../dist/worker/index.js');
  const { workerConfigOptions } = await import('../dist/worker/supervisor.js');
  const received: Array<{ headers: Record<string, unknown>; body: string }> =
    [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += String(chunk)));
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      res.statusCode = 200;
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-replay-urls-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    publicBaseUrl: 'http://127.0.0.1:5173',
    webhooks: { allowLoopback: true },
  });
  try {
    const file = await uploadPng(stack.files, principal, {
      filename: 'replay.png',
      preset: 'thumbnail',
    });
    const logged = await stack.files.listEvents(
      { principal },
      { fileId: file.id, types: ['processing.completed'] },
    );
    assert.equal(logged.events.length, 1);
    const event = logged.events[0]!;
    // The log never stores URLs.
    assert.equal(/https?:\/\//.test(JSON.stringify(event.payload)), false);

    const report = await stack.files.replayEvents(
      { principal },
      {
        to: `http://127.0.0.1:${port}/replay`,
        after: encodeEventCursor(event.createdAt, '0'),
        secret: 'whsec_replay_urls',
        types: ['processing.completed'],
      },
    );
    assert.equal(report.replayed, 1);
    const options = workerConfigOptions(stack.files.config);
    await runWorker({
      options: {
        ...options,
        processing: { ...options.processing, mode: 'worker', spawn: 'never' },
      },
      maxIdleMs: 600,
    });
    assert.equal(received.length, 1);
    const delivered = JSON.parse(received[0]!.body) as {
      eventId: string;
      event: string;
      versions?: Record<string, { url?: string }>;
    };
    assert.equal(delivered.eventId, event.id);
    assert.equal(delivered.event, 'processing.completed');
    assert.equal(
      received[0]!.headers['x-filevora-event'],
      'processing.completed',
    );
    const urls = Object.values(delivered.versions ?? {})
      .map((v) => v.url)
      .filter((u): u is string => typeof u === 'string');
    assert.ok(urls.length >= 1, 'replayed body carries delivery URLs');
    for (const url of urls) assert.match(url, /^https?:\/\//);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
