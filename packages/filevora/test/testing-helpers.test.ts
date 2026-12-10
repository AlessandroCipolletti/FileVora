import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertProgress,
  createTestFiles,
  sampleMp4,
  samplePdf,
  samplePng,
  uploadBytes,
} from '../dist/testing/index.js';

test('testing helpers encode an image and keep PDF and video fixtures local', async () => {
  const harness = await createTestFiles();
  const redisBefore = process.env.REDIS_URL;
  try {
    const image = await uploadBytes(
      harness,
      samplePng(),
      'dot.png',
      'image/png',
    );
    assert.equal(image.processingState, 'ready');
    await assertProgress(harness, image.id, {
      state: 'ready',
      terminal: true,
      phase: 'processing',
      versions: ['_original', 'thumbnail', 'optimized', 'hd'],
    });

    const pdf = await uploadBytes(
      harness,
      await samplePdf(),
      'pages.pdf',
      'application/pdf',
    );
    assert.equal(pdf.processingState, 'none');
    await assertProgress(harness, pdf.id, {
      state: 'none',
      terminal: true,
      versions: ['_original'],
    });

    const video = await sampleMp4();
    assert.ok(video.byteLength > 32);
    assert.equal(process.env.REDIS_URL, redisBefore);
  } finally {
    await harness.close();
  }
});

test('createTestFiles evaluates upload, image preset, and delivery URLs without a running Redis server', async () => {
  const harness = await createTestFiles({
    queue: { redisUrl: 'redis://127.0.0.1:1' },
  });
  try {
    const image = await uploadBytes(
      harness,
      samplePng(),
      'eval.png',
      'image/png',
    );
    assert.equal(image.processingState, 'ready');
    const delivery = await harness.files.getDeliveryUrls(
      image.id,
      { baseUrl: 'http://localhost:3000/api/files' },
      { principal: harness.principal },
    );
    assert.equal(typeof delivery.original?.url, 'string');
    assert.deepEqual(Object.keys(delivery.variants).sort(), [
      'hd',
      'optimized',
      'thumbnail',
    ]);
    for (const target of Object.values(delivery.variants)) {
      assert.equal(typeof target.url, 'string');
      assert.ok(
        target.url.startsWith('http://localhost:3000/api/files/content/'),
      );
    }
    const redisBefore = process.env.REDIS_URL;
    const filesRedisBefore = process.env.FILES_REDIS_URL;
    delete process.env.REDIS_URL;
    delete process.env.FILES_REDIS_URL;
    try {
      const report = await harness.files.doctor();
      assert.equal(report.ok, false);
      const redisCheck = report.checks.find((c) => c.id === 'redis');
      assert.equal(redisCheck?.status, 'fail');
    } finally {
      if (redisBefore !== undefined) process.env.REDIS_URL = redisBefore;
      if (filesRedisBefore !== undefined) {
        process.env.FILES_REDIS_URL = filesRedisBefore;
      }
    }
  } finally {
    await harness.close();
  }
});
