/**
 * 1.9.0 placeholder timing on progress SSE/JSON and inline at verify (ADR 0041 step 04).
 * Inline latency on small PNGs is typically sub-50ms on CI hardware (see ADR 0041).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { computePlaceholder } from '../dist/placeholders/compute.js';
import { runWorker } from '../dist/worker/index.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack } from './local-stack.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const ctx = { principal };

const placeholderOpts = {
  placeholders: {
    enabled: true,
    formats: ['thumbhash'] as Array<'thumbhash' | 'blurhash'>,
    dominantColor: true,
    palette: false,
    pdf: 'existing' as const,
    inlineMaxBytes: 5_242_880,
  },
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function uploadPng(
  files: Awaited<ReturnType<typeof startLocalStack>>['files'],
  body: Buffer,
  name: string,
) {
  const session = await files.createUpload(
    {
      filename: name,
      mimeType: 'image/png',
      bytes: body.byteLength,
    },
    { principal },
  );
  await files.writePart(session.id, 1, body, { principal });
  return files.completeUpload(session.id, {}, { principal });
}

test('processing snapshot includes placeholder before terminal ready', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-ph-progress-'));
  const stack = await startLocalStack(dir, {
    dedup: { mode: 'share' },
    upload: { chunkBytes: 64 * 1024 },
    processing: { mode: 'worker', spawn: 'never' },
    defaults: {
      allowedMimeTypes: ['image/png'],
      maxFileBytes: 30 * 1024 * 1024,
    },
    ...placeholderOpts,
  });
  const files = stack.files;
  const options = workerConfigOptions(files.config);
  try {
    const body = await sharp({
      create: {
        width: 2400,
        height: 1800,
        channels: 3,
        background: { r: 30, g: 140, b: 220 },
      },
    })
      .png()
      .toBuffer();
    const record = await uploadPng(files, body, 'large.png');
    await files.process(record.id, {}, { principal });
    let mid: Awaited<ReturnType<typeof files.processingSnapshot>> | undefined;
    const worker = runWorker({ once: true, options });
    const until = Date.now() + 60_000;
    while (Date.now() < until) {
      const snap = await files.processingSnapshot(record.id, ctx);
      if (snap.placeholder) {
        mid = snap;
        if (!snap.terminal) break;
      }
      if (snap.terminal && snap.state === 'ready') break;
      await sleep(30);
    }
    await worker;
    assert.ok(
      mid?.placeholder,
      'expected placeholder on a non-terminal snapshot',
    );
    assert.notEqual(mid?.state, 'ready');
    assert.ok(mid?.placeholder?.thumbhash);
    const terminal = await files.processingSnapshot(record.id, ctx);
    assert.equal(terminal.state, 'ready');
    assert.ok(terminal.terminal);
    assert.ok(terminal.placeholder?.thumbhash);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('completeUpload returns inline placeholder for a small PNG', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-ph-inline-'));
  const stack = await startLocalStack(dir, {
    dedup: { mode: 'share' },
    upload: { chunkBytes: 64 * 1024 },
    processing: { mode: 'worker', spawn: 'never' },
    defaults: {
      allowedMimeTypes: ['image/png'],
      maxFileBytes: 20 * 1024 * 1024,
    },
    ...placeholderOpts,
  });
  const files = stack.files;
  try {
    const body = await sharp({
      create: {
        width: 48,
        height: 36,
        channels: 3,
        background: { r: 220, g: 40, b: 90 },
      },
    })
      .png()
      .toBuffer();
    const started = performance.now();
    const record = await uploadPng(files, body, 'tiny.png');
    const elapsed = performance.now() - started;
    assert.ok(
      elapsed < 5_000,
      `inline placeholder should stay fast (took ${elapsed.toFixed(0)}ms)`,
    );
    assert.ok(record.placeholder);
    assert.equal(record.placeholder!.width, 48);
    assert.equal(record.placeholder!.height, 36);
    assert.equal(record.placeholder!.source, 'original');
    assert.ok(record.placeholder!.thumbhash);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('corrupt image bytes yield null placeholder without throwing', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-ph-corrupt-'));
  const badPath = path.join(dir, 'truncated.png');
  try {
    writeFileSync(
      badPath,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
    );
    const placeholder = await computePlaceholder({
      placeholders: placeholderOpts.placeholders,
      maxPixels: 40_000_000,
      mime: 'image/png',
      sourcePath: badPath,
    });
    assert.equal(placeholder, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const stackDir = mkdtempSync(path.join(tmpdir(), 'filevora-ph-corrupt-job-'));
  const stack = await startLocalStack(stackDir, {
    dedup: { mode: 'share' },
    upload: { chunkBytes: 64 * 1024 },
    processing: { mode: 'worker', spawn: 'never' },
    defaults: {
      allowedMimeTypes: ['image/png'],
      maxFileBytes: 20 * 1024 * 1024,
    },
    ...placeholderOpts,
  });
  const files = stack.files;
  const options = workerConfigOptions(files.config);
  try {
    const body = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: 10, g: 10, b: 10 },
      },
    })
      .png()
      .toBuffer();
    const record = await uploadPng(files, body, 'ok.png');
    await files.process(record.id, {}, { principal });
    await runWorker({ once: true, options });
    const snap = await files.processingSnapshot(record.id, ctx);
    assert.equal(snap.state, 'ready');
    assert.ok(snap.terminal);
    assert.ok(snap.placeholder?.thumbhash);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(stackDir, { recursive: true, force: true });
  }
});
