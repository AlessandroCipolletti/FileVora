import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import type { BulkJobRef, BulkResult } from '../dist/types/index.js';
import { captureTelemetry } from '../dist/testing/index.js';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './trash-helpers.ts';

const principal = { id: 'user-bulk-ev', tenantId: 'tenant-bulk-ev' };
const ctx = { principal };

function isBulkResult(out: BulkResult | BulkJobRef): out is BulkResult {
  return 'items' in out;
}

async function readStream(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function openService() {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-ev-tel-'));
  const capture = await captureTelemetry({ resolveFrom: import.meta.url });
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    telemetry: {
      tracerProvider: capture.tracerProvider,
      meterProvider: capture.meterProvider,
    },
  });
  return { dir, stack, files: stack.files, capture };
}

async function closeService(opened: {
  dir: string;
  stack: { files: { close(): Promise<void> }; closeEmulator(): Promise<void> };
  capture: { stop(): Promise<void> };
}) {
  await opened.stack.files.close();
  await opened.stack.closeEmulator();
  await opened.capture.stop();
  rmSync(opened.dir, { recursive: true, force: true });
}

test('sync bulk tags emit lifecycle events and bulkId on audit', async () => {
  const opened = await openService();
  try {
    const a = await uploadPng(opened.files, principal, { filename: 'a.png' });
    const b = await uploadPng(opened.files, principal, { filename: 'b.png' });
    const tagged = await opened.files.bulk(
      {
        operation: 'tags',
        fileIds: [a.id, b.id],
        params: { add: [{ tag: 'bulk-ev', category: 'custom' }] },
      },
      ctx,
    );
    assert.ok(isBulkResult(tagged));
    const tenantEvents = (
      await opened.files.listEvents(ctx, {
        types: ['bulk.started', 'bulk.completed'],
      })
    ).events;
    const started = tenantEvents.find((e) => e.type === 'bulk.started');
    const completed = tenantEvents.find((e) => e.type === 'bulk.completed');
    assert.ok(started);
    assert.ok(completed);
    assert.equal(started.payload.bulkId, tagged.bulkId);
    assert.equal(completed.payload.bulkId, tagged.bulkId);
    assert.equal(completed.payload.total, 2);
    assert.equal('fileIds' in completed.payload, false);
    assert.equal('items' in completed.payload, false);

    const trashed = await opened.files.bulk(
      { operation: 'trash', fileIds: [a.id] },
      ctx,
    );
    assert.ok(isBulkResult(trashed));
    const trashAudit = (
      await opened.files.listEvents(ctx, {
        fileId: a.id,
        types: ['audit.file.trash'],
      })
    ).events[0];
    assert.ok(trashAudit);
    const details = trashAudit.payload.details as { bulkId?: string };
    assert.equal(details.bulkId, trashed.bulkId);
  } finally {
    await closeService(opened);
  }
});

test('bulk and archive telemetry spans and metrics omit file ids', async () => {
  const opened = await openService();
  try {
    const a = await uploadPng(opened.files, principal, { filename: 'z.png' });
    await opened.capture.reset();
    await opened.files.bulk(
      {
        operation: 'favorite',
        fileIds: [a.id],
        params: { favorite: true },
      },
      ctx,
    );
    const grant = await opened.files.createArchive({ fileIds: [a.id] }, ctx);
    const token = grant.url.split('/content/archive/')[1] ?? '';
    await opened.capture.reset();
    const stream = await opened.files.openArchiveStream(token);
    await readStream(stream.stream);

    const spans = opened.capture.spans();
    assert.ok(spans.some((s) => s.name === 'filevora.archive.stream'));
    const metricJson = JSON.stringify(await opened.capture.metrics());
    assert.equal(metricJson.includes(a.id), false);
  } finally {
    await closeService(opened);
  }
});
