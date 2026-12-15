import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { captureTelemetry } from '../dist/testing/index.js';
import type { Files } from '../dist/server/index.js';
import { PNG, uploadPng } from './usage-helpers.ts';
import { startLocalStack } from './local-stack.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };

async function openService() {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-dedup-ev-tel-'));
  const capture = await captureTelemetry({ resolveFrom: import.meta.url });
  const stack = await startLocalStack(dir, {
    dedup: { mode: 'share' },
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
  stack: { files: Files; closeEmulator: () => Promise<void> };
  capture: { stop(): Promise<void> };
}) {
  await opened.stack.files.close();
  await opened.stack.closeEmulator();
  await opened.capture.stop();
  rmSync(opened.dir, { recursive: true, force: true });
}

function payloadText(payload: unknown): string {
  return JSON.stringify(payload);
}

test('shared upload events set deduplicated and omit checksum hex', async () => {
  const opened = await openService();
  try {
    await uploadPng(opened.files, principal, { filename: 'a.png' });
    const second = await uploadPng(opened.files, principal, {
      filename: 'b.png',
    });
    const events = (
      await opened.files.listEvents({ principal }, { fileId: second.id })
    ).events;
    const upload = events.find((event) => event.type === 'upload.completed');
    const processing = events.find(
      (event) => event.type === 'processing.completed',
    );
    assert.ok(upload);
    assert.ok(processing);
    assert.equal(upload.payload.deduplicated, true);
    assert.equal(processing.payload.deduplicated, true);
    assert.equal(
      payloadText(upload.payload).includes(second.checksum ?? ''),
      false,
    );
    assert.equal(
      payloadText(processing.payload).includes(second.checksum ?? ''),
      false,
    );
  } finally {
    await closeService(opened);
  }
});

test('share increments dedup metrics without checksum on spans', async () => {
  const opened = await openService();
  try {
    await uploadPng(opened.files, principal, { filename: 'a.png' });
    await opened.capture.reset();
    await uploadPng(opened.files, principal, { filename: 'b.png' });
    const metrics = await opened.capture.metrics();
    const hits = metrics.find(
      (metric) => metric.name === 'filevora.dedup.hits',
    );
    const saved = metrics.find(
      (metric) => metric.name === 'filevora.dedup.saved_bytes',
    );
    assert.ok(hits);
    assert.ok(saved);
    const hitPoint = hits.points[hits.points.length - 1];
    assert.equal(hitPoint?.attributes['filevora.dedup.outcome'], 'shared');
    const savedPoint = saved.points[saved.points.length - 1];
    assert.equal(savedPoint?.value, PNG.byteLength);

    const spans = opened.capture.spans();
    const complete = spans.find(
      (span) => span.name === 'filevora.upload.complete',
    );
    assert.ok(complete);
    assert.equal(complete.attributes['filevora.dedup.outcome'], 'shared');
    const spanJson = JSON.stringify(complete.attributes);
    assert.ok(!/[a-f0-9]{64}/i.test(spanJson));
  } finally {
    await closeService(opened);
  }
});
