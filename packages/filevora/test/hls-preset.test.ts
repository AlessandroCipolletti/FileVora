import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import sharp from 'sharp';
import { isFileSdkError } from '../dist/errors/error.js';
import { hlsPackagePrefix } from '../dist/hls/keys.js';
import { assertHlsOptions, resolveHlsOptions } from '../dist/hls/options.js';
import {
  customPresetMap,
  listPresets,
  presetNamesFor,
} from '../dist/presets/catalog.js';
import { expandTransform } from '../dist/presets/expand.js';
import { assertRecipe } from '../dist/processors/ffmpeg.js';
import { openStorage } from '../dist/storage/stage.js';
import { createTestFiles, type TestFiles } from '../dist/testing/index.js';
import {
  parseAssetTransform,
  validOperations,
} from '../dist/transform/schema.js';
import type { FileRecord } from '../dist/types/index.js';

const SLOW = { timeout: 240_000 };
const HLS_CONFIG = { defaultRenditions: [360, 720], segmentSeconds: 4 };

let root = '';
let available = false;
const media = { land: '', audioM4a: '', audioMp4: '', png: '' };

function ffmpeg(args: string[]): void {
  const result = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-y', ...args],
    { encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`ffmpeg failed: ${result.stderr}`);
}

before(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'filevora-hls-preset-'));
  media.png = path.join(root, 'wide.png');
  await sharp({
    create: {
      width: 800,
      height: 400,
      channels: 3,
      background: { r: 20, g: 80, b: 40 },
    },
  })
    .png()
    .toFile(media.png);
  if (spawnSync('ffmpeg', ['-version']).status !== 0) return;
  if (spawnSync('ffprobe', ['-version']).status !== 0) return;
  media.land = path.join(root, 'land.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=1280x720:rate=30:duration=20',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=20',
    '-shortest',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '30',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    media.land,
  ]);
  media.audioM4a = path.join(root, 'tone.m4a');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=3',
    '-c:a',
    'aac',
    media.audioM4a,
  ]);
  // A video container that holds only audio.
  media.audioMp4 = path.join(root, 'tone.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=3',
    '-c:a',
    'aac',
    '-f',
    'mp4',
    media.audioMp4,
  ]);
  available = true;
});

after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function skipWithoutFfmpeg(t: { skip: (message?: string) => void }): boolean {
  if (available) return false;
  t.skip('ffmpeg and ffprobe are not available');
  return true;
}

function rejectedWith(code: string) {
  return (error: unknown) => isFileSdkError(error) && error.code === code;
}

async function upload(
  h: TestFiles,
  file: string,
  mimeType: string,
  preset?: string,
): Promise<FileRecord> {
  const body = new Uint8Array(readFileSync(file));
  const ctx = { principal: h.principal };
  const session = await h.files.createUpload(
    {
      filename: path.basename(file),
      mimeType,
      bytes: body.byteLength,
      ...(preset ? { preset } : {}),
    },
    ctx,
  );
  for (let part = 1; part <= session.partCount; part += 1) {
    const start = (part - 1) * session.partSize;
    await h.files.writePart(
      session.id,
      part,
      body.subarray(start, start + session.partSize),
      ctx,
    );
  }
  return h.files.completeUpload(session.id, {}, ctx);
}

async function prefixKeys(h: TestFiles, prefix: string): Promise<string[]> {
  const storage = await openStorage(h.files.config.storage);
  try {
    return (await storage.list(prefix)).map((item) => item.key);
  } finally {
    await storage.close?.();
  }
}

test('video.hls options are validated without zod and resolved over config', () => {
  assert.deepEqual(assertHlsOptions(undefined), {});
  assert.deepEqual(
    assertHlsOptions({ op: 'video.hls', renditions: [360], audio: 'muxed' }),
    { renditions: [360], audio: 'muxed' },
  );
  for (const bad of [
    { segmentSeconds: 1 },
    { segmentSeconds: 11 },
    { segmentSeconds: 2.5 },
    { renditions: [] },
    { renditions: [361] },
    { renditions: [142] },
    { renditions: [2162] },
    { renditions: [240, 360, 480, 720, 1080, 1440, 2160] },
    { audio: 'x' },
    { segmentFormat: 'mkv' },
    { bitrates: { '720': 1 } },
    { bitrates: { '72': 800_000 } },
    { bitrates: { '720p': 800_000 } },
    { args: '-vf' },
    { op: 'video.resize' },
    'renditions',
  ]) {
    assert.throws(
      () => assertHlsOptions(bad),
      rejectedWith('INVALID_RECIPE'),
      JSON.stringify(bad),
    );
  }
  const config = {
    defaultRenditions: [360, 720],
    segmentSeconds: 4,
    bitrates: { '360': 700_000, '720': 2_500_000 },
  };
  assert.deepEqual(resolveHlsOptions(undefined, config), {
    renditions: [360, 720],
    segmentSeconds: 4,
    audio: 'shared',
    segmentFormat: 'fmp4',
    bitrates: { '360': 700_000, '720': 2_500_000 },
  });
  assert.deepEqual(
    resolveHlsOptions(
      {
        renditions: [720, 360, 720],
        segmentSeconds: 2,
        audio: 'muxed',
        segmentFormat: 'ts',
        bitrates: { '720': 3_000_000 },
      },
      config,
    ),
    {
      renditions: [360, 720],
      segmentSeconds: 2,
      audio: 'muxed',
      segmentFormat: 'ts',
      bitrates: { '360': 700_000, '720': 3_000_000 },
    },
  );
  // Without config: the built-in defaults.
  const defaults = resolveHlsOptions(undefined);
  assert.deepEqual(defaults.renditions, [360, 480, 720, 1080]);
  assert.equal(defaults.segmentSeconds, 6);
  assert.equal(defaults.bitrates['1080'], 5_000_000);

  // The legacy recipe surface validates video.hls with the same rules.
  assertRecipe([{ kind: 'video.hls', hls: { renditions: [360] } }]);
  assert.throws(
    () => assertRecipe([{ kind: 'video.hls', hls: { segmentSeconds: 30 } }]),
    rejectedWith('INVALID_RECIPE'),
  );
});

test('video.hls transform validation rejects bad options and mixes', () => {
  const bad: unknown[] = [
    [{ op: 'video.hls', segmentSeconds: 1 }],
    [{ op: 'video.hls', segmentSeconds: 11 }],
    [{ op: 'video.hls', renditions: [361] }],
    [{ op: 'video.hls', renditions: [] }],
    [
      {
        op: 'video.hls',
        renditions: [240, 360, 480, 720, 1080, 1440, 2160],
      },
    ],
    [{ op: 'video.hls', audio: 'x' }],
    [{ op: 'video.hls', args: '-vf' }],
    [{ op: 'video.hls', bitrates: { '720': 1 } }],
    [{ op: 'video.hls' }, { op: 'video.poster' }],
    [{ op: 'video.hls' }, { op: 'video.hls' }],
  ];
  for (const operations of bad) {
    assert.throws(
      () => parseAssetTransform({ operations }),
      rejectedWith('TRANSFORM_REJECTED'),
      JSON.stringify(operations),
    );
  }
  const only = parseAssetTransform({
    operations: [{ op: 'video.hls', renditions: [360], segmentSeconds: 2 }],
  });
  assert.equal(only.operations[0]?.op, 'video.hls');
  assert.ok(validOperations('video/mp4').includes('video.hls'));
  assert.ok(!validOperations('image/png').includes('video.hls'));

  // A lone video.hls becomes a versions job; other media types are refused.
  const expanded = expandTransform(
    { operations: [{ op: 'video.hls', renditions: [360] }] },
    'video/mp4',
  );
  assert.equal(expanded.mode, 'versions');
  if (expanded.mode === 'versions') {
    assert.equal(expanded.preset.name, 'hls');
    assert.deepEqual(
      expanded.preset.outputs.map((output) => output.version),
      ['hls'],
    );
  }
  assert.throws(
    () => expandTransform({ operations: [{ op: 'video.hls' }] }, 'image/png'),
    rejectedWith('TRANSFORM_REJECTED'),
  );
  // A transform preset plus video.hls is an edit of the original: refused.
  const withPreset = expandTransform(
    { preset: 'video-720p', operations: [{ op: 'video.hls' }] },
    'video/mp4',
  );
  assert.equal(withPreset.mode, 'operations');
  // The `video-hls` preset publishes versions and takes no operations.
  assert.throws(
    () =>
      expandTransform(
        { preset: 'video-hls', operations: [{ op: 'video.poster' }] },
        'video/mp4',
      ),
    rejectedWith('TRANSFORM_REJECTED'),
  );
});

test('video-hls is listed for video only and marked experimental', () => {
  assert.ok(presetNamesFor('video').includes('video-hls'));
  assert.ok(!presetNamesFor('image').includes('video-hls'));
  assert.ok(!presetNamesFor('audio').includes('video-hls'));
  const summary = listPresets().find((preset) => preset.name === 'video-hls');
  assert.deepEqual(summary, {
    name: 'video-hls',
    families: ['video'],
    source: 'builtin',
    delivery: 'versions',
    versions: ['hls'],
    experimental: true,
  });
  // Existing presets are unchanged and carry no experimental flag.
  const media = listPresets().find((preset) => preset.name === 'media-library');
  assert.deepEqual(media, {
    name: 'media-library',
    families: ['image', 'video', 'audio'],
    source: 'builtin',
    delivery: 'legacy',
    versions: ['HD', 'STD', 'SD'],
  });
});

test('custom presets accept one video.hls operation and always write hls', () => {
  const map = customPresetMap({
    'my-hls': {
      family: 'video',
      operations: [{ op: 'video.hls', renditions: [360] }],
    },
    'named-hls': {
      family: 'video',
      version: 'hls',
      operations: [{ op: 'video.hls' }],
    },
  });
  assert.equal(map['my-hls']?.version, 'hls');
  assert.equal(map['named-hls']?.version, 'hls');
  const listed = listPresets(map).find((preset) => preset.name === 'my-hls');
  assert.equal(listed?.delivery, 'versions');
  assert.deepEqual(listed?.versions, ['hls']);
  assert.equal(listed?.experimental, true);

  // video.hls combines with frame stills, named like the built-in presets.
  const combo = customPresetMap({
    'hls-kit': {
      family: 'video',
      operations: [
        { op: 'video.hls', renditions: [360] },
        { op: 'video.poster', atMs: 0, width: 320 },
        { op: 'video.sprite', columns: 2, rows: 2, cellWidth: 80 },
        { op: 'video.poster', atPercent: 50, width: 320 },
      ],
    },
  });
  const kit = listPresets(combo).find((preset) => preset.name === 'hls-kit');
  assert.deepEqual(kit, {
    name: 'hls-kit',
    families: ['video'],
    source: 'custom',
    delivery: 'versions',
    versions: ['poster', 'sprite', 'poster-2', 'hls'],
    experimental: true,
  });

  // A custom preset without video.hls is shaped as before.
  const plain = customPresetMap({
    stills: {
      family: 'video',
      operations: [
        { op: 'video.poster' },
        { op: 'video.sprite', columns: 2, rows: 2 },
      ],
    },
  });
  assert.deepEqual(
    listPresets(plain).find((preset) => preset.name === 'stills'),
    {
      name: 'stills',
      families: ['video'],
      source: 'custom',
      delivery: 'versions',
      versions: ['stills'],
    },
  );

  for (const preset of [
    {
      family: 'video',
      operations: [{ op: 'video.hls' }, { op: 'video.resize', height: 360 }],
    },
    {
      family: 'video',
      operations: [
        { op: 'video.hls' },
        { op: 'video.trim', startMs: 0, endMs: 2000 },
      ],
    },
    {
      family: 'video',
      operations: [{ op: 'video.hls' }, { op: 'video.hls' }],
    },
    {
      family: 'video',
      version: 'stream',
      operations: [{ op: 'video.hls' }, { op: 'video.poster' }],
    },
    { family: 'video', version: 'stream', operations: [{ op: 'video.hls' }] },
    { family: 'image', operations: [{ op: 'video.hls' }] },
    { family: 'video', operations: [{ op: 'video.hls', renditions: [361] }] },
  ]) {
    assert.throws(
      () => customPresetMap({ bad: preset }),
      rejectedWith('INVALID_CONFIG'),
      JSON.stringify(preset),
    );
  }
});

test(
  'upload with preset video-hls stores an hls version with details',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const h = await createTestFiles({ hls: HLS_CONFIG });
    const ctx = { principal: h.principal };
    try {
      const uploaded = await upload(h, media.land, 'video/mp4', 'video-hls');
      assert.equal(uploaded.processingState, 'ready');
      const record = await h.files.get(uploaded.id, ctx);
      assert.equal(record.processingState, 'ready');
      const variant = record.variants.find((item) => item.name === 'hls');
      assert.ok(variant, 'hls variant');
      assert.equal(variant.recipeId, 'video-hls');
      assert.equal(variant.hls?.segmentSeconds, 4);
      const version = record.info?.versions.hls;
      assert.ok(version, 'versions.hls');
      assert.equal(version.status, 'ready');
      assert.equal(version.mime, 'application/vnd.apple.mpegurl');
      assert.ok((version.bytes ?? 0) > 0);
      assert.ok(Math.abs((version.durationMs ?? 0) - 20_000) < 300);
      assert.equal(version.width, 1280);
      assert.equal(version.height, 720);
      assert.ok(version.hls, 'hls details');
      assert.deepEqual(
        version.hls.renditions.map((rendition) => rendition.name),
        ['360p', '720p'],
      );
      assert.equal(version.hls.segmentSeconds, 4);
      assert.equal(version.hls.segmentFormat, 'fmp4');
      assert.equal(version.hls.audio, 'shared');
      for (const rendition of version.hls.renditions) {
        assert.ok(rendition.bitrate > 0);
        assert.match(rendition.codecs ?? '', /^avc1\.64/);
      }
      // Internal fields stay internal.
      assert.equal('segmentCount' in version.hls, false);
      assert.equal('encoder' in version.hls, false);
      const keys = await prefixKeys(
        h,
        hlsPackagePrefix(
          h.principal.tenantId,
          uploaded.id,
          version.hls.packageId,
        ),
      );
      assert.ok(keys.some((key) => key.endsWith('/master.m3u8')));
      assert.ok(keys.some((key) => key.endsWith('/720p/index.m3u8')));

      // Reprocess with onlyFailed keeps the ready package.
      await h.files.reprocessFile(uploaded.id, { onlyFailed: true }, ctx);
      const again = await h.files.get(uploaded.id, ctx);
      assert.equal(
        again.info?.versions.hls?.hls?.packageId,
        version.hls.packageId,
      );
    } finally {
      await h.close();
    }
  },
);

test(
  'video.hls transform writes and then replaces the package',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const h = await createTestFiles({ hls: HLS_CONFIG });
    const ctx = { principal: h.principal };
    try {
      // A preset that does not encode video, so the original lands quickly.
      const uploaded = await upload(h, media.land, 'video/mp4', 'poster');
      assert.equal(uploaded.processingState, 'ready');

      const first = await h.files.transform(
        uploaded.id,
        {
          operations: [
            { op: 'video.hls', renditions: [360], segmentSeconds: 2 },
          ],
        },
        ctx,
      );
      assert.equal(first.fileId, uploaded.id);
      assert.equal(first.replace, false);
      const one = await h.files.get(uploaded.id, ctx);
      assert.equal(one.processingState, 'ready');
      const v1 = one.info?.versions.hls;
      assert.ok(v1?.hls);
      assert.deepEqual(
        v1.hls.renditions.map((rendition) => rendition.name),
        ['360p'],
      );
      assert.equal(v1.hls.segmentSeconds, 2);
      assert.equal(
        one.variants.find((item) => item.name === 'hls')?.recipeId,
        'hls',
      );
      // The poster from the upload stays.
      assert.ok(one.info?.versions.poster);
      const oldPrefix = hlsPackagePrefix(
        h.principal.tenantId,
        uploaded.id,
        v1.hls.packageId,
      );
      assert.ok((await prefixKeys(h, oldPrefix)).length > 0);

      await h.files.transform(
        uploaded.id,
        { operations: [{ op: 'video.hls', renditions: [360, 720] }] },
        ctx,
      );
      const two = await h.files.get(uploaded.id, ctx);
      const v2 = two.info?.versions.hls;
      assert.ok(v2?.hls);
      assert.notEqual(v2.hls.packageId, v1.hls.packageId);
      assert.deepEqual(
        v2.hls.renditions.map((rendition) => rendition.name),
        ['360p', '720p'],
      );
      // Config default segment length when the operation leaves it out.
      assert.equal(v2.hls.segmentSeconds, 4);
      assert.deepEqual(await prefixKeys(h, oldPrefix), []);
      assert.equal(
        two.variants.filter((item) => item.name === 'hls').length,
        1,
      );

      // The file's preset is now the synthesized `hls`: a reprocess without
      // a preset keeps the ready package, a forced one re-encodes with the
      // config defaults (the transform's options live only on its job).
      assert.equal(two.preset, 'hls');
      const kept = await h.files.reprocessFile(uploaded.id, {}, ctx);
      assert.equal(kept.state, 'succeeded', JSON.stringify(kept));
      const afterKept = await h.files.get(uploaded.id, ctx);
      assert.equal(afterKept.processingState, 'ready');
      assert.equal(
        afterKept.info?.versions.hls?.hls?.packageId,
        v2.hls.packageId,
      );
      const forced = await h.files.reprocessFile(
        uploaded.id,
        { onlyFailed: false },
        ctx,
      );
      assert.equal(forced.state, 'succeeded', JSON.stringify(forced));
      const v3 = (await h.files.get(uploaded.id, ctx)).info?.versions.hls;
      assert.ok(v3?.hls);
      assert.notEqual(v3.hls.packageId, v2.hls.packageId);
      assert.deepEqual(
        v3.hls.renditions.map((rendition) => rendition.name),
        ['360p', '720p'],
      );

      // Validation happens before any job is queued.
      for (const operations of [
        [{ op: 'video.hls', segmentSeconds: 1 }],
        [{ op: 'video.hls', segmentSeconds: 11 }],
        [{ op: 'video.hls', renditions: [361] }],
        [{ op: 'video.hls', renditions: [] }],
        [
          {
            op: 'video.hls',
            renditions: [240, 360, 480, 720, 1080, 1440, 2160],
          },
        ],
        [{ op: 'video.hls', audio: 'x' }],
        [{ op: 'video.hls', args: '-vf' }],
        [{ op: 'video.hls' }, { op: 'video.poster' }],
        [{ op: 'video.hls', bitrates: { '720': 1 } }],
      ]) {
        await assert.rejects(
          () =>
            h.files.transform(
              uploaded.id,
              { operations } as unknown as Parameters<
                TestFiles['files']['transform']
              >[1],
              ctx,
            ),
          rejectedWith('TRANSFORM_REJECTED'),
          JSON.stringify(operations),
        );
      }
      await assert.rejects(
        () =>
          h.files.transform(
            uploaded.id,
            { preset: 'video-720p', operations: [{ op: 'video.hls' }] },
            ctx,
          ),
        rejectedWith('TRANSFORM_REJECTED'),
      );
      const unchanged = await h.files.get(uploaded.id, ctx);
      assert.equal(
        unchanged.info?.versions.hls?.hls?.packageId,
        v3.hls.packageId,
      );

      // The legacy recipe executor does not run HLS.
      await h.files
        .process(uploaded.id, { transforms: [{ kind: 'video.hls' }] }, ctx)
        .catch(() => undefined);
      const jobs = await h.files.listJobs(ctx, {
        fileId: uploaded.id,
        state: 'failed',
      });
      // (Sync mode reuses the inline job id, so the row type is not asserted.)
      assert.ok(jobs.items.some((job) => job.errorCode === 'INVALID_RECIPE'));
    } finally {
      await h.close();
    }
  },
);

test('video.hls on an image is refused and media-library is unchanged', async () => {
  const h = await createTestFiles({ hls: HLS_CONFIG });
  const ctx = { principal: h.principal };
  try {
    const image = await upload(h, media.png, 'image/png', 'media-library');
    assert.deepEqual(image.variants.map((variant) => variant.name).sort(), [
      'HD',
      'SD',
      'STD',
    ]);
    await assert.rejects(
      () =>
        h.files.transform(image.id, { operations: [{ op: 'video.hls' }] }, ctx),
      rejectedWith('TRANSFORM_REJECTED'),
    );
    await assert.rejects(
      () => h.files.transform(image.id, { preset: 'video-hls' }, ctx),
      rejectedWith('TRANSFORM_REJECTED'),
    );
  } finally {
    await h.close();
  }
});

test('a custom video.hls preset produces hls on upload', SLOW, async (t) => {
  if (skipWithoutFfmpeg(t)) return;
  const h = await createTestFiles({
    hls: HLS_CONFIG,
    presets: {
      'my-hls': {
        family: 'video',
        operations: [{ op: 'video.hls', renditions: [360] }],
      },
      'hls-kit': {
        family: 'video',
        operations: [
          { op: 'video.hls', renditions: [360] },
          { op: 'video.poster', atMs: 0, width: 320 },
          { op: 'video.sprite', columns: 2, rows: 2, cellWidth: 80 },
        ],
      },
    },
  });
  const ctx = { principal: h.principal };
  try {
    const uploaded = await upload(h, media.land, 'video/mp4', 'my-hls');
    assert.equal(uploaded.processingState, 'ready');
    const record = await h.files.get(uploaded.id, ctx);
    const version = record.info?.versions.hls;
    assert.ok(version?.hls);
    assert.deepEqual(
      version.hls.renditions.map((rendition) => rendition.name),
      ['360p'],
    );
    assert.equal(version.hls.segmentSeconds, 4);
    assert.equal(
      record.variants.find((item) => item.name === 'hls')?.recipeId,
      'my-hls',
    );

    // HLS next to frame stills in one custom preset.
    const kit = await upload(h, media.land, 'video/mp4', 'hls-kit');
    assert.equal(kit.processingState, 'ready');
    const kitRecord = await h.files.get(kit.id, ctx);
    assert.deepEqual(kitRecord.variants.map((item) => item.name).sort(), [
      'hls',
      'poster',
      'sprite',
      'sprite-json',
      'sprite-vtt',
    ]);
    assert.equal(kitRecord.info?.versions.poster?.mime, 'image/webp');
    assert.deepEqual(
      kitRecord.info?.versions.hls?.hls?.renditions.map((item) => item.name),
      ['360p'],
    );
  } finally {
    await h.close();
  }
});

test('audio sources cannot become HLS', SLOW, async (t) => {
  if (skipWithoutFfmpeg(t)) return;
  const h = await createTestFiles({ hls: HLS_CONFIG });
  const ctx = { principal: h.principal };
  try {
    // An audio file: the preset family check refuses it up front.
    await assert.rejects(
      () => upload(h, media.audioM4a, 'audio/mp4', 'video-hls'),
      rejectedWith('TRANSFORM_REJECTED'),
    );

    // A video container with only audio: processing fails.
    const uploaded = await upload(h, media.audioMp4, 'video/mp4', 'video-hls');
    const record = await h.files.get(uploaded.id, ctx);
    assert.equal(record.processingState, 'failed');
    assert.equal(record.info?.versions.hls, undefined);
    const jobs = await h.files.listJobs(ctx, {
      fileId: uploaded.id,
      state: 'failed',
    });
    assert.ok(
      jobs.items.some((job) => job.errorCode === 'HLS_UNSUPPORTED_SOURCE'),
      JSON.stringify(jobs.items.map((job) => job.errorCode)),
    );
    const events = await h.files.listEvents(ctx, {
      fileId: uploaded.id,
      types: ['processing.failed'],
    });
    assert.equal(events.events.length, 1);
  } finally {
    await h.close();
  }
});
