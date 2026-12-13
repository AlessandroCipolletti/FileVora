import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFilesHandler } from '../dist/http/index.js';
import { encodeEventCursor, insertEventRow } from '../dist/events/outbox.js';
import { startLocalStack } from './local-stack.ts';

const principal = { id: 'user-sse', tenantId: 'tenant-events-sse' };

type Sql = { transaction: <T>(fn: () => Promise<T>) => Promise<T> };

async function dbOf(files: unknown): Promise<Sql> {
  return (files as { db: () => Promise<Sql> }).db();
}

interface SseMessage {
  id: string | null;
  event: string | null;
  data: string;
}

/** Read SSE messages until `count` data messages arrive, then cancel. */
async function readSse(
  response: Response,
  count: number,
  timeoutMs = 10_000,
): Promise<SseMessage[]> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const out: SseMessage[] = [];
  let buffer = '';
  const deadline = Date.now() + timeoutMs;
  try {
    while (out.length < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out after ${out.length}`);
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('read timeout')), remaining),
        ),
      ]);
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let index = buffer.indexOf('\n\n');
      while (index !== -1) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        index = buffer.indexOf('\n\n');
        let id: string | null = null;
        let event: string | null = null;
        const data: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith(':')) continue;
          if (line.startsWith('id: ')) id = line.slice(4);
          else if (line.startsWith('event: ')) event = line.slice(7);
          else if (line.startsWith('data: ')) data.push(line.slice(6));
        }
        if (data.length > 0) out.push({ id, event, data: data.join('\n') });
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return out;
}

async function seed(sql: Sql, n: number, offset = 0): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const event = await insertEventRow(sql as never, {
      tenantId: principal.tenantId,
      fileId: `file_sse_${offset + i}`,
      type: 'upload.completed',
      payload: { schemaVersion: 1, event: 'upload.completed', i: offset + i },
      actor: 'system',
    });
    ids.push(event.id);
    // Distinct created_at values keep the expected order obvious.
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  return ids;
}

test('GET /events/stream yields events and resumes from Last-Event-ID without gaps or duplicates', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-sse-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const sql = await dbOf(stack.files);
    const seeded = await seed(sql, 5);
    const handler = createFilesHandler({
      files: stack.files,
      authenticate: async () => principal,
      authorize: async () => true,
      policy: async () => ({}),
    });
    const first = await handler(
      new Request('http://localhost/events/stream', {
        headers: { accept: 'text/event-stream' },
      }),
    );
    assert.equal(first.status, 200);
    assert.match(first.headers.get('content-type') ?? '', /text\/event-stream/);
    const firstBatch = await readSse(first, 3);
    assert.equal(firstBatch.length, 3);
    const firstIds = firstBatch.map(
      (m) => (JSON.parse(m.data) as { id: string }).id,
    );
    assert.deepEqual(firstIds, seeded.slice(0, 3));
    for (const message of firstBatch) {
      const event = JSON.parse(message.data) as {
        id: string;
        createdAt: string;
        tenantId: string;
      };
      assert.equal(event.tenantId, principal.tenantId);
      // The SSE id is the resume cursor for exactly this event.
      assert.equal(message.id, encodeEventCursor(event.createdAt, event.id));
    }

    // Simulated disconnect; more events land while the client is away.
    const more = await seed(sql, 2, 5);
    const resumed = await handler(
      new Request('http://localhost/events/stream', {
        headers: {
          accept: 'text/event-stream',
          'last-event-id': firstBatch[2]!.id!,
        },
      }),
    );
    assert.equal(resumed.status, 200);
    const rest = await readSse(resumed, 4);
    const restIds = rest.map((m) => (JSON.parse(m.data) as { id: string }).id);
    assert.deepEqual(restIds, [...seeded.slice(3), ...more]);
    assert.equal(
      restIds.some((id) => firstIds.includes(id)),
      false,
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /events/stream pushes an event written after the stream opened', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-sse-live-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const sql = await dbOf(stack.files);
    const handler = createFilesHandler({
      files: stack.files,
      authenticate: async () => principal,
      authorize: async () => true,
      policy: async () => ({}),
    });
    const res = await handler(
      new Request('http://localhost/events/stream?types=file.trashed'),
    );
    assert.equal(res.status, 200);
    const pending = readSse(res, 1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await insertEventRow(sql as never, {
      tenantId: principal.tenantId,
      fileId: 'file_sse_other',
      type: 'upload.completed',
      payload: { schemaVersion: 1 },
    });
    const wanted = await insertEventRow(sql as never, {
      tenantId: principal.tenantId,
      fileId: 'file_sse_live',
      type: 'file.trashed',
      payload: { schemaVersion: 1 },
      redisUrl: process.env.REDIS_URL ?? null,
    });
    const [message] = await pending;
    assert.equal((JSON.parse(message!.data) as { id: string }).id, wanted.id);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /events/stream: events.read deny is 403; expired Last-Event-ID is 410', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-sse-auth-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const seen: string[] = [];
    const denied = createFilesHandler({
      files: stack.files,
      authenticate: async () => principal,
      authorize: async ({ operation }) => {
        seen.push(operation);
        return operation !== 'events.read';
      },
      policy: async () => ({}),
    });
    const res = await denied(new Request('http://localhost/events/stream'));
    assert.equal(res.status, 403);
    assert.deepEqual(seen, ['events.read']);

    const allowed = createFilesHandler({
      files: stack.files,
      authenticate: async () => principal,
      authorize: async () => true,
      policy: async () => ({}),
    });
    const expired = await allowed(
      new Request('http://localhost/events/stream', {
        headers: {
          'last-event-id': encodeEventCursor(
            '2000-01-01T00:00:00.000Z',
            'evt_old',
          ),
        },
      }),
    );
    assert.equal(expired.status, 410);
    const body = (await expired.json()) as { code?: string };
    assert.equal(body.code, 'EVENTS_CURSOR_EXPIRED');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
