import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { createUploadClient } from '../dist/client/index.js';
import { FileSdkError } from '../dist/errors/error.js';
import { createFilesHandler } from '../dist/http/index.js';
import type { Files, TransformRequest } from '../dist/server/index.js';
import { runWorker } from '../dist/worker/index.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack } from './local-stack.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };

async function filesFor(dir: string) {
  return startLocalStack(dir, {
    upload: { chunkBytes: 64 * 1024 },
    processing: { mode: 'worker', spawn: 'never' },
    defaults: {
      allowedMimeTypes: ['image/png', 'video/mp4', 'application/pdf'],
    },
  });
}

async function upload(files: Files, name: string, mime: string, body: Buffer) {
  const session = await files.createUpload(
    { filename: name, mimeType: mime, bytes: body.byteLength },
    { principal },
  );
  await files.writePart(session.id, 1, body, { principal });
  return files.completeUpload(session.id, {}, { principal });
}

function transformOf(files: Files, assetId: string, config: unknown) {
  return files.transform(assetId, config as TransformRequest, { principal });
}

function code(error: unknown): FileSdkError {
  assert.ok(error instanceof FileSdkError);
  return error;
}

test('transform config errors name the field, the type, and the valid operations', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-transform-err-'));
  const stack = await filesFor(dir);
  const files = stack.files;
  try {
    const png = await sharp({
      create: {
        width: 32,
        height: 24,
        channels: 3,
        background: { r: 10, g: 20, b: 30 },
      },
    })
      .png()
      .toBuffer();
    const image = await upload(files, 'dot.png', 'image/png', png);
    await assert.rejects(
      () => transformOf(files, image.id, { operations: [{ op: 'nope' }] }),
      (error: unknown) => {
        const sdk = code(error);
        assert.equal(sdk.code, 'TRANSFORM_REJECTED');
        assert.equal(typeof sdk.context?.field, 'string');
        return true;
      },
    );
    await assert.rejects(
      () =>
        transformOf(files, image.id, {
          operations: [{ op: 'pdf.removePages', pages: [1] }],
        }),
      (error: unknown) => {
        const sdk = code(error);
        assert.equal(sdk.code, 'TRANSFORM_REJECTED');
        assert.equal(sdk.context?.detectedType, 'image/png');
        assert.deepEqual(sdk.context?.validOperations, [
          'image.resize',
          'image.crop',
        ]);
        assert.match(String(sdk.context?.field), /operations\[0\]\.op/);
        return true;
      },
    );
    await assert.rejects(
      () =>
        transformOf(files, image.id, {
          operations: [{ op: 'video.trim', startMs: 0, endMs: 10 }],
        }),
      (error: unknown) => code(error).context?.detectedType === 'image/png',
    );
    await assert.rejects(
      () =>
        transformOf(files, image.id, {
          operations: [
            { op: 'image.crop', x: 0, y: 0, width: 100, height: 100 },
          ],
        }),
      (error: unknown) => {
        const sdk = code(error);
        assert.equal(sdk.context?.field, 'operations[0].width');
        assert.match(String(sdk.context?.reason), /outside 32x24/);
        return true;
      },
    );
    await assert.rejects(
      () =>
        transformOf(files, image.id, {
          extra: true,
          operations: [{ op: 'image.resize', width: 8 }],
        }),
      (error: unknown) => code(error).context?.field === 'extra',
    );
    await assert.rejects(
      () =>
        transformOf(files, 'file_missing', {
          operations: [{ op: 'image.resize', width: 8 }],
        }),
      (error: unknown) => code(error).code === 'FILE_NOT_FOUND',
    );
    await files.delete(image.id, { principal });
    await assert.rejects(
      () =>
        transformOf(files, image.id, {
          operations: [{ op: 'image.resize', width: 8 }],
        }),
      (error: unknown) => code(error).code === 'FILE_NOT_FOUND',
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('image, video, and PDF transforms run on the queue in stored mode', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-transform-'));
  const storedDir = mkdtempSync(path.join(tmpdir(), 'filevora-transform-db-'));
  const stack = await filesFor(dir);
  const files = stack.files;
  const storedStack = await filesFor(storedDir);
  const stored = storedStack.files;
  try {
    const png = await sharp({
      create: {
        width: 40,
        height: 20,
        channels: 3,
        background: { r: 200, g: 10, b: 10 },
      },
    })
      .png()
      .toBuffer();
    const image = await upload(files, 'wide.png', 'image/png', png);
    const defaultCopy = await transformOf(files, image.id, {
      operations: [{ op: 'image.resize', width: 8, height: 8 }],
    });
    assert.equal(defaultCopy.launched, true);
    assert.equal(defaultCopy.replace, false);
    assert.notEqual(defaultCopy.fileId, image.id);
    assert.equal(defaultCopy.sourceFileId, image.id);
    assert.equal(defaultCopy.jobId.startsWith('job_'), true);
    await runWorker({ once: true, options: workerConfigOptions(files.config) });
    const created = await files.get(defaultCopy.fileId, { principal });
    assert.equal(created.processingState, 'ready');
    const sourceAfterCopy = await files.get(image.id, { principal });
    assert.equal(sourceAfterCopy.bytes, image.bytes);

    const launched = await transformOf(files, image.id, {
      replace: true,
      operations: [
        { op: 'image.crop', x: 0, y: 0, width: 20, height: 20 },
        { op: 'image.resize', width: 10, height: 10 },
      ],
    });
    assert.equal(launched.launched, true);
    assert.equal(launched.replace, true);
    assert.equal(launched.fileId, image.id);
    assert.equal(launched.jobId.startsWith('job_'), true);
    await runWorker({ once: true, options: workerConfigOptions(files.config) });
    const replaced = await files.get(image.id, { principal });
    assert.equal(replaced.processingState, 'ready');
    const original = replaced.variants.find((v) => v.name === '_original');
    assert.equal(original?.width, 10);
    assert.equal(original?.height, 10);
    const snap = await files.processingSnapshot(
      image.id,
      { principal },
      {
        baseUrl: 'http://app.local',
      },
    );
    assert.equal(snap.terminal, true);
    assert.equal(snap.phase, 'processing');
    assert.equal(snap.fileId, image.id);
    assert.match(
      snap.versions?._original?.url ?? '',
      /\/content\/|X-Amz-Algorithm/,
    );

    const videoPath = path.join(dir, 'clip.mp4');
    const generated = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=red:s=64x64:d=0.4',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        videoPath,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(generated.status, 0, generated.stderr);
    const { readFileSync } = await import('node:fs');
    const video = await upload(
      files,
      'clip.mp4',
      'video/mp4',
      readFileSync(videoPath),
    );
    const videoJob = await transformOf(files, video.id, {
      replace: true,
      operations: [
        { op: 'video.crop', x: 0, y: 0, width: 32, height: 32 },
        { op: 'video.trim', startMs: 0, endMs: 200 },
        { op: 'video.resize', width: 16, height: 16 },
      ],
    });
    assert.equal(videoJob.fileId, video.id);
    await runWorker({ once: true, options: workerConfigOptions(files.config) });
    const videoReady = await files.get(video.id, { principal });
    assert.equal(videoReady.detectedMime, 'video/mp4');
    assert.equal(videoReady.processingState, 'ready');

    const pdf = await PDFDocument.create();
    pdf.addPage([40, 40]);
    pdf.addPage([40, 40]);
    const pdfBytes = Buffer.from(await pdf.save());
    const document = await upload(
      stored,
      'two.pdf',
      'application/pdf',
      pdfBytes,
    );
    const pdfJob = await transformOf(stored, document.id, {
      replace: true,
      operations: [{ op: 'pdf.removePages', pages: [2] }],
    });
    assert.equal(pdfJob.fileId, document.id);
    await runWorker({
      once: true,
      options: workerConfigOptions(stored.config),
    });
    const pdfReady = await stored.get(document.id, { principal });
    assert.equal(pdfReady.processingState, 'ready');
    assert.equal(pdfReady.variants.length > 0, true);

    const handler = createFilesHandler({
      files,
      async authenticate() {
        return principal;
      },
      async authorize() {
        return true;
      },
      async policy() {
        return {};
      },
    });
    const client = createUploadClient({
      endpoint: 'http://app.local',
      fetch: (input, init) => handler(new Request(input, init)),
    });
    const viaClient = await client.transform(image.id, {
      replace: false,
      operations: [{ op: 'image.resize', width: 6, height: 6 }],
    });
    assert.equal(viaClient.launched, true);
    assert.notEqual(viaClient.fileId, image.id);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    await storedStack.files.close();
    await storedStack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
    rmSync(storedDir, { recursive: true, force: true });
  }
});
