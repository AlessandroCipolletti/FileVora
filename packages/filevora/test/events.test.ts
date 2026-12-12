import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFilesHandler } from '../dist/http/index.js';
import { encodeEventCursor } from '../dist/events/outbox.js';
import { isFileSdkError } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './usage-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-events' };

test('lifecycle writes events without webhooks; payloads have no URLs', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const file = await uploadPng(stack.files, principal, {
      filename: 'pic.png',
      preset: 'thumbnail',
    });
    const page = await stack.files.listEvents(
      { principal },
      { fileId: file.id, limit: 50 },
    );
    assert.ok(page.events.length >= 1);
    const types = new Set(page.events.map((e) => e.type));
    assert.ok(
      types.has('upload.completed') || types.has('processing.completed'),
    );
    for (const event of page.events) {
      const raw = JSON.stringify(event.payload);
      assert.equal(
        /https?:\/\//.test(raw),
        false,
        `URL leaked in ${event.type}`,
      );
      assert.equal(raw.includes('/content/'), false);
    }

    await stack.files.trash(file.id, { principal });
    const afterTrash = await stack.files.listEvents(
      { principal },
      { fileId: file.id, types: ['file.trashed', 'audit.file.trash'] },
    );
    assert.ok(afterTrash.events.length >= 1);
    assert.ok(afterTrash.events.some((e) => e.actor === principal.id));
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('event log and webhook share eventId; webhook job is enqueued', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-wh-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    webhooks: {
      url: 'http://127.0.0.1:9/hooks',
      secret: 'whsec_test',
      allowLoopback: true,
    },
    publicBaseUrl: 'http://127.0.0.1:5173',
  });
  try {
    const file = await uploadPng(stack.files, principal, {
      filename: 'pic.png',
      preset: 'thumbnail',
    });
    const page = await stack.files.listEvents(
      { principal },
      { fileId: file.id, types: ['upload.completed'] },
    );
    assert.ok(page.events.length >= 1);
    const logged = page.events[0]!;
    assert.equal(typeof logged.payload.eventId, 'string');
    assert.equal(logged.payload.eventId, logged.id);
    assert.equal(
      /https?:\/\/[^"]*\/content\//.test(JSON.stringify(logged.payload)),
      false,
    );

    const jobs = await stack.files.listJobs(
      { principal },
      { fileId: file.id, type: 'webhook' },
    );
    // Webhook job row exists when a target is configured (delivery may fail to :9).
    assert.ok(jobs.items.length >= 1);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EVENTS_CURSOR_EXPIRED when after is older than retention', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-cursor-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    events: { retentionDays: 7 },
  });
  try {
    const stale = encodeEventCursor('2000-01-01T00:00:00.000Z', 'evt_old');
    await assert.rejects(
      () => stack.files.listEvents({ principal }, { after: stale }),
      (error: unknown) =>
        isFileSdkError(error) && error.code === 'EVENTS_CURSOR_EXPIRED',
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP events.read deny returns 403', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-events-http-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const handler = createFilesHandler({
      files: stack.files,
      authenticate: async () => principal,
      authorize: async ({ operation }) => operation !== 'events.read',
      policy: async () => ({}),
    });
    const res = await handler(
      new Request('http://localhost/events', { method: 'GET' }),
    );
    assert.equal(res.status, 403);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
