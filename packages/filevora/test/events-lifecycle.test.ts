/**
 * Prompt tests #10 and #11: every lifecycle action writes exactly one event,
 * with and without a webhook target; with a target, each event drives exactly
 * one webhook job that carries the same event id; and a committed change keeps
 * its event even when the webhook enqueue fails.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { FilesOptions } from '../dist/config/schema.js';
import type { Files } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
import { createMockGemini } from './search-helpers.ts';
import { uploadPng } from './usage-helpers.ts';

const principal = { id: 'user-life', tenantId: 'tenant-events-lifecycle' };
const ctx = { principal };

type Sql = {
  all: <T>(s: string, p?: unknown[]) => Promise<T[]>;
  run: (s: string, p?: unknown[]) => Promise<unknown>;
};

async function dbOf(files: Files): Promise<Sql> {
  return (files as unknown as { db: () => Promise<Sql> }).db();
}

const LIFECYCLE = [
  'upload.completed',
  'processing.completed',
  'transform.completed',
  'description.completed',
  'file.trashed',
  'file.restored',
  'file.purged',
];

async function countsFor(
  files: Files,
  fileIds: string[],
): Promise<{ counts: Map<string, number>; ids: string[] }> {
  const counts = new Map<string, number>();
  const ids: string[] = [];
  for (const fileId of fileIds) {
    const page = await files.listEvents(ctx, {
      fileId,
      types: LIFECYCLE,
      limit: 200,
    });
    for (const event of page.events) {
      counts.set(event.type, (counts.get(event.type) ?? 0) + 1);
      ids.push(event.id);
    }
  }
  return { counts, ids };
}

async function runLifecycle(
  name: string,
  extra: FilesOptions,
  webhooks: boolean,
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), `filevora-life-${name}-`));
  const gemini = createMockGemini();
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    trash: { enabled: true, retentionDays: 30 },
    publicBaseUrl: 'http://127.0.0.1:5173',
    descriptions: {
      apiKey: 'test-key',
      fetchImpl: gemini.fetchImpl,
      retryDelayMs: 0,
    },
    ...extra,
  });
  try {
    const files = stack.files;
    const file = await uploadPng(files, principal, { preset: 'thumbnail' });
    await files.describeFile(file.id, ctx);
    const launched = await files.transform(
      file.id,
      { operations: [{ op: 'image.resize', width: 8, height: 8 }] } as never,
      ctx,
    );
    await files.trash(file.id, ctx);
    await files.restore(file.id, ctx);
    await files.trash(file.id, ctx);
    await files.purge(file.id, ctx);

    const { counts, ids } = await countsFor(files, [file.id, launched.fileId]);
    assert.equal(counts.get('upload.completed'), 1);
    // The source and the transform copy each finish processing once.
    assert.equal(counts.get('processing.completed') ?? 0, 1);
    assert.equal(counts.get('transform.completed'), 1);
    assert.equal(counts.get('description.completed'), 1);
    assert.equal(counts.get('file.trashed'), 2, 'two trash actions');
    assert.equal(counts.get('file.restored'), 1);
    assert.equal(counts.get('file.purged'), 1);
    assert.equal(new Set(ids).size, ids.length, 'event ids are unique');

    const sql = await dbOf(files);
    const jobs = await sql.all<{ descriptor_json: string }>(
      `SELECT descriptor_json FROM filevora_jobs WHERE type = 'webhook' AND tenant_id = ?`,
      [principal.tenantId],
    );
    const eventIds = jobs.map(
      (j) => (JSON.parse(j.descriptor_json) as { eventId?: string }).eventId,
    );
    if (!webhooks) {
      assert.equal(jobs.length, 0);
      return;
    }
    for (const id of ids) {
      assert.equal(
        eventIds.filter((e) => e === id).length,
        1,
        `exactly one webhook job for event ${id}`,
      );
    }
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('every lifecycle action writes exactly one event without webhooks', async () => {
  await runLifecycle('plain', {}, false);
});

test('every lifecycle action writes exactly one event and one webhook job with webhooks', async () => {
  await runLifecycle(
    'hooks',
    {
      webhooks: {
        url: 'http://127.0.0.1:9/hooks',
        secret: 'whsec_life',
        allowLoopback: true,
      },
    },
    true,
  );
});

test('a committed change keeps its event when the webhook enqueue fails', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-life-whfail-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    trash: { enabled: true, retentionDays: 30 },
    webhooks: { allowLoopback: false },
  });
  try {
    const files = stack.files;
    const file = await uploadPng(files, principal);
    const sql = await dbOf(files);
    // A stored per-file target that the URL rules now refuse: every enqueue throws.
    await sql.run(`UPDATE files SET metadata_json = ? WHERE id = ?`, [
      JSON.stringify({
        filevoraWebhookUrl: 'http://127.0.0.1:9/hooks',
        filevoraWebhookSecret: 'whsec_refused',
      }),
      file.id,
    ]);
    const trashed = await files.trash(file.id, ctx);
    assert.ok(trashed.trashedAt);
    const page = await files.listEvents(ctx, {
      fileId: file.id,
      types: ['file.trashed'],
    });
    assert.equal(page.events.length, 1);
    const hooks = await files.listJobs(ctx, {
      fileId: file.id,
      type: 'webhook',
    });
    assert.equal(hooks.items.length, 0);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
