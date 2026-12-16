import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import {
  BENCH_DETECTORS,
  defaultFixtureDir,
  loadLabeledSet,
  parseBenchArgs,
  runSmartCropBenchmark,
  subjectPixelBox,
} from '../bench/smart-crop.ts';

const REQUIRED_TAGS = [
  'portrait',
  'group',
  'product',
  'landscape',
  'small-subject',
  'text',
];

function finiteStat(value: unknown, name: string): number {
  assert.equal(typeof value, 'number', name);
  assert.ok(Number.isFinite(value), name);
  return value as number;
}

test(
  'committed smart-crop set produces metrics and html',
  { timeout: 180_000 },
  async () => {
    const loaded = loadLabeledSet(defaultFixtureDir());
    assert.ok(loaded.images.length >= 20 && loaded.images.length <= 30);
    const tags = new Set(loaded.images.flatMap((image) => image.tags));
    for (const tag of REQUIRED_TAGS) {
      assert.ok(tags.has(tag), tag);
    }
    assert.ok(
      loaded.images.some(
        (image) =>
          image.file === 'portrait-on-wide.png' &&
          image.tags.includes('portrait'),
      ),
    );

    for (const image of loaded.images) {
      const meta = await sharp(image.path).metadata();
      const width = meta.width ?? 0;
      const height = meta.height ?? 0;
      assert.equal(Math.max(width, height), 640, image.file);
      const box = subjectPixelBox(image.subject, width, height);
      const { data, info } = await sharp(image.path)
        .ensureAlpha()
        .raw()
        .toBuffer({
          resolveWithObject: true,
        });
      const background = [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0];
      let subjectPixels = 0;
      const channels = info.channels ?? 4;
      for (let y = box.y; y < box.y + box.height; y++) {
        for (let x = box.x; x < box.x + box.width; x++) {
          const offset = (y * width + x) * channels;
          if (
            data[offset] !== background[0] ||
            data[offset + 1] !== background[1] ||
            data[offset + 2] !== background[2]
          ) {
            subjectPixels += 1;
          }
        }
      }
      assert.ok(subjectPixels > 0, `${image.file} subject box is empty`);
    }

    const outDir = mkdtempSync(
      path.join(tmpdir(), 'filevora-smart-crop-test-'),
    );
    try {
      const result = await runSmartCropBenchmark({
        dir: loaded.dir,
        sets: ['16:9', '4:3'],
        detectors: [...BENCH_DETECTORS],
        outDir,
      });
      const metrics = JSON.parse(
        readFileSync(path.join(outDir, 'metrics.json'), 'utf8'),
      ) as { detectors: Record<string, Record<string, unknown>> };
      const html = readFileSync(path.join(outDir, 'index.html'), 'utf8');
      assert.equal(html, result.html);
      const markup = html.replace(
        /data:image\/png;base64,[A-Za-z0-9+/=]+/g,
        '',
      );
      assert.equal(
        markup.includes('http://') || markup.includes('https://'),
        false,
      );

      for (const name of BENCH_DETECTORS) {
        const row = metrics.detectors[name];
        assert.ok(row, name);
        const hitRate = finiteStat(row.hitRate, `${name}.hitRate`);
        const retention = finiteStat(row.retention, `${name}.retention`);
        const misses = finiteStat(row.misses, `${name}.misses`);
        const count = finiteStat(row.count, `${name}.count`);
        finiteStat(row.meanFocusDistance, `${name}.meanFocusDistance`);
        finiteStat(row.meanMs, `${name}.meanMs`);
        assert.ok(hitRate >= 0 && hitRate <= 1);
        assert.ok(retention >= 0 && retention <= 1);
        assert.ok(misses >= 0 && misses <= count);
        assert.ok(html.includes(name));
        const orientations = row.orientations as
          Record<string, { ratios?: unknown }> | undefined;
        assert.ok(orientations);
        for (const orientation of ['landscape', 'portrait', 'square']) {
          const group = orientations[orientation];
          assert.ok(group, `${name} ${orientation}`);
          finiteStat(
            (group as { hitRate?: unknown }).hitRate,
            `${name}.${orientation}.hitRate`,
          );
          assert.ok(group.ratios);
        }
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  },
);

test('--dir accepts a folder with one generated png', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-smart-crop-dir-'));
  const outDir = mkdtempSync(
    path.join(tmpdir(), 'filevora-smart-crop-dir-out-'),
  );
  try {
    await sharp({
      create: {
        width: 80,
        height: 80,
        channels: 3,
        background: { r: 12, g: 14, b: 16 },
      },
    })
      .png()
      .toFile(path.join(dir, 'one.png'));
    writeFileSync(
      path.join(dir, 'labels.json'),
      `${JSON.stringify({
        images: [
          {
            file: 'one.png',
            subject: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
            tags: ['product'],
          },
        ],
      })}\n`,
    );

    const args = parseBenchArgs([
      '--dir',
      dir,
      '--set',
      '4:3',
      '--detectors',
      'attention',
    ]);
    assert.equal(args.dir, path.resolve(dir));
    assert.deepEqual(args.sets, ['4:3']);
    assert.deepEqual(args.detectors, ['attention']);

    const loaded = loadLabeledSet(args.dir);
    assert.equal(loaded.images.length, 1);
    assert.equal(loaded.images[0]?.file, 'one.png');

    const { metrics, html } = await runSmartCropBenchmark({ ...args, outDir });
    const row = metrics.detectors.attention;
    assert.equal(typeof row?.hitRate, 'number');
    assert.equal(typeof row?.retention, 'number');
    assert.equal(typeof row?.meanFocusDistance, 'number');
    assert.equal(typeof row?.meanMs, 'number');
    assert.equal(metrics.detectors.smartcrop, undefined);
    assert.ok(html.includes('attention'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('a detector miss is not scored as a centered crop', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-smart-crop-miss-'));
  const outDir = mkdtempSync(
    path.join(tmpdir(), 'filevora-smart-crop-miss-out-'),
  );
  try {
    await sharp({
      create: {
        width: 200,
        height: 200,
        channels: 3,
        background: { r: 20, g: 20, b: 20 },
      },
    })
      .composite([
        {
          input: {
            create: {
              width: 40,
              height: 40,
              channels: 3,
              background: { r: 240, g: 240, b: 240 },
            },
          },
          left: 80,
          top: 80,
        },
      ])
      .png()
      .toFile(path.join(dir, 'center.png'));
    writeFileSync(
      path.join(dir, 'labels.json'),
      `${JSON.stringify({
        images: [
          {
            file: 'center.png',
            subject: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 },
            tags: ['product'],
          },
        ],
      })}\n`,
    );

    async function scoreMiss(attention: () => Promise<null>): Promise<void> {
      const { metrics, html } = await runSmartCropBenchmark({
        dir,
        sets: ['4:3'],
        detectors: ['attention'],
        outDir,
        detectorOverrides: { attention },
      });
      const row = metrics.detectors.attention;
      assert.ok(row);
      assert.ok(row.count > 0);
      assert.equal(row.misses, row.count);
      assert.equal(row.hitRate, 0);
      assert.equal(row.retention, 0);
      assert.equal(row.meanFocusDistance, 1);
      const markup = html.replace(
        /data:image\/png;base64,[A-Za-z0-9+/=]+/g,
        '',
      );
      assert.match(markup, /<p>miss<\/p>/);
      assert.match(markup, /<figcaption>attention 4:3 1:1 miss<\/figcaption>/);
      assert.equal(markup.includes(' hit'), false);
    }

    await scoreMiss(async () => null);
    await scoreMiss(async () => {
      throw new Error('detector failed');
    });

    const scored = await runSmartCropBenchmark({
      dir,
      sets: ['4:3'],
      detectors: ['attention'],
      outDir,
      detectorOverrides: {
        attention: async () => ({ x: 0.5, y: 0.5, source: 'attention' }),
      },
    });
    const center = scored.metrics.detectors.attention;
    assert.equal(center?.misses, 0);
    assert.equal(center?.hitRate, 1);
    assert.equal(center?.retention, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('unknown detector names fail with a message', () => {
  assert.throws(
    () => parseBenchArgs(['--detectors', 'faces']),
    /Unknown detector "faces"/,
  );
  assert.throws(
    () => parseBenchArgs(['--detectors', 'smartcrop,nope']),
    /Unknown detector "nope"/,
  );
});
