/**
 * Manual focus, smart-crop-only reprocess, backfill, dedup, archives, and
 * telemetry. Smart crop stays off unless a test turns it on.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../dist/cli/main.js';
import { WEBHOOK_EVENT_NAMES } from '../dist/webhooks/deliver.js';
import { hostSql } from '../dist/metadata/host-sql.js';
import { openSqlite, type Sql } from '../dist/metadata/sqlite.js';
import { loadSharp } from '../dist/processors/image.js';
import type { Files } from '../dist/server/index.js';
import { reopenLocalFiles, startLocalStack } from './local-stack.ts';
import { expectRejectsCode } from './trash-helpers.ts';
import {
  installContextManager,
  memoryMetrics,
  memoryTracing,
  metricPoints,
} from './telemetry-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const ctx = { principal };

const smartOn = {
  enabled: true,
  detector: 'attention',
  ratioSet: '16:9' as const,
  minTrim: 0.25,
};

type VariantRow = {
  name: string;
  recipe_id: string;
  bytes: number;
  checksum: string;
  status: string;
  storage_key: string;
  created_at: string;
  metadata_json: string | null;
};

async function picture(width: number, height: number): Promise<Uint8Array> {
  const sharp = await loadSharp();
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 3;
      raw[offset] = Math.round((x / Math.max(1, width - 1)) * 255);
      raw[offset + 1] = Math.round((y / Math.max(1, height - 1)) * 180);
      raw[offset + 2] = 48;
    }
  }
  const body = await sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
  return new Uint8Array(body);
}

async function withStack(
  overrides: Parameters<typeof startLocalStack>[1],
  run: (env: {
    dir: string;
    files: Files;
    emulatorUrl: string;
  }) => Promise<void>,
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-smart-life-'));
  const stack = await startLocalStack(dir, {
    upload: { chunkBytes: 8 * 1024 * 1024 },
    ...overrides,
  });
  try {
    await run({
      dir,
      files: stack.files,
      emulatorUrl: stack.emulatorUrl,
    });
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function upload(files: Files, body: Uint8Array, preset?: string) {
  const session = await files.createUpload(
    {
      filename: 'photo.png',
      mimeType: 'image/png',
      bytes: body.byteLength,
      ...(preset ? { preset } : {}),
    },
    ctx,
  );
  await files.writePart(session.id, 1, body, ctx);
  return files.completeUpload(session.id, {}, ctx);
}

function sqlOf(dir: string): Sql {
  return hostSql(openSqlite(path.join(dir, 'meta.sqlite')));
}

async function variantsOf(sql: Sql, fileId: string): Promise<VariantRow[]> {
  return sql.all<VariantRow>(
    `SELECT name, recipe_id, bytes, checksum, status, storage_key, created_at, metadata_json
     FROM variants WHERE file_id = ? ORDER BY name ASC`,
    [fileId],
  );
}

async function focusJson(sql: Sql, fileId: string): Promise<string | null> {
  const row = await sql.get<{ focus_json: string | null }>(
    'SELECT focus_json FROM files WHERE id = ?',
    [fileId],
  );
  return row?.focus_json ?? null;
}

function envFor(files: Files): Record<string, string> {
  const s3 = files.config.storage.s3;
  return {
    FILEVORA_ENV: 'test',
    FILEVORA_DATABASE_URL: files.config.database.url ?? '',
    REDIS_URL: files.config.queue.redisUrl ?? '',
    FILEVORA_S3_ENDPOINT: s3.endpoint ?? '',
    FILEVORA_S3_BUCKET: s3.bucket,
    FILEVORA_S3_REGION: s3.region ?? 'us-east-1',
    FILEVORA_S3_ACCESS_KEY_ID: s3.accessKeyId ?? 'test',
    FILEVORA_S3_SECRET_ACCESS_KEY: s3.secretAccessKey ?? 'test',
    FILEVORA_S3_FORCE_PATH_STYLE: 'true',
    FILEVORA_SMART_CROP_ENABLED: 'true',
    FILEVORA_SMART_CROP_DETECTOR: 'attention',
    FILEVORA_SMART_CROP_RATIO_SET: '16:9',
    FILEVORA_SMART_CROP_MIN_TRIM: '0.25',
  };
}

function cliJson(stdout: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  assert.ok(start >= 0 && end > start, stdout);
  return JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
}

function privateLeak(
  attributes: Record<string, unknown>,
  fileId: string,
): string | undefined {
  for (const [key, value] of Object.entries(attributes)) {
    if (key === 'x' || key === 'y' || key === 'filevora.file.id') return key;
    if (value === fileId) return `${key}=${String(value)}`;
    if (typeof value === 'string' && value.includes(fileId)) {
      return `${key}=${value}`;
    }
  }
  return undefined;
}

test('setFocus stores a manual point, clear removes it, and bad calls write nothing', async () => {
  await withStack({ smartCrop: smartOn }, async ({ dir, files }) => {
    const image = await picture(320, 180);
    const uploaded = await upload(files, image);
    const sql = sqlOf(dir);
    try {
      const before = await variantsOf(sql, uploaded.id);
      const hd = before.find((row) => row.name === 'hd');
      assert.ok(hd);
      assert.equal(await focusJson(sql, uploaded.id), null);

      await expectRejectsCode(
        files.setFocus(uploaded.id, { x: 1.5, y: 0.2 }, ctx),
        'FOCUS_INVALID',
      );
      await expectRejectsCode(
        files.setFocus(uploaded.id, { x: Number.NaN, y: 0.2 }, ctx),
        'FOCUS_INVALID',
      );
      assert.equal(await focusJson(sql, uploaded.id), null);

      const note = await files.createTextFile(
        { text: 'note', name: 'note.txt' },
        ctx,
      );
      await expectRejectsCode(
        files.setFocus(note.id, { x: 0.2, y: 0.4 }, ctx),
        'SMART_CROP_UNSUPPORTED',
      );
      assert.equal(await focusJson(sql, note.id), null);

      await expectRejectsCode(
        files.reprocessFile(
          uploaded.id,
          { smartCropOnly: true, placeholdersOnly: true },
          ctx,
        ),
        'INVALID_CONFIG',
      );

      const focused = await files.setFocus(
        uploaded.id,
        { x: 0.2, y: 0.8 },
        ctx,
      );
      assert.equal(focused.focus?.source, 'manual');
      assert.equal(focused.focus?.x, 0.2);
      assert.equal(focused.focus?.y, 0.8);
      const stored = await focusJson(sql, uploaded.id);
      assert.equal(
        stored,
        JSON.stringify({ x: 0.2, y: 0.8, source: 'manual' }),
      );
      const after = await variantsOf(sql, uploaded.id);
      const smart = after.find((row) => row.name === 'hd-smart');
      assert.equal(smart?.status, 'ready');
      assert.match(smart?.recipe_id ?? '', /\/m\/0\.2000\/0\.8000$/);
      const hdAfter = after.find((row) => row.name === 'hd');
      assert.equal(hdAfter?.checksum, hd.checksum);
      assert.equal(hdAfter?.created_at, hd.created_at);
      const thumb = before.find((row) => row.name === 'thumbnail');
      const thumbAfter = after.find((row) => row.name === 'thumbnail');
      assert.equal(thumbAfter?.checksum, thumb?.checksum);

      const seen: string[] = [];
      const allow = new Set([
        'file.read',
        'file.list',
        'file.delete',
        'file.trash',
        'file.rename',
        'files.reprocess',
      ]);
      await expectRejectsCode(
        files.setFocus(
          uploaded.id,
          { x: 0.1, y: 0.1 },
          {
            principal,
            authorize: async (input) => {
              seen.push(input.operation);
              return allow.has(input.operation);
            },
          },
        ),
        'FORBIDDEN',
      );
      assert.deepEqual(seen, ['file.focus']);
      assert.equal(await focusJson(sql, uploaded.id), stored);

      const cleared = await files.setFocus(uploaded.id, null, ctx);
      assert.equal(await focusJson(sql, uploaded.id), null);
      assert.notEqual(cleared.focus?.source, 'manual');
    } finally {
      await sql.close();
    }
  });
});

test('setFocus is rejected when smart crop is disabled and writes nothing', async () => {
  await withStack({}, async ({ dir, files }) => {
    const note = await files.createTextFile(
      { text: 'note', name: 'note.txt' },
      ctx,
    );
    await expectRejectsCode(
      files.setFocus(note.id, { x: 0.2, y: 0.4 }, ctx),
      'SMART_CROP_DISABLED',
    );
    const sql = sqlOf(dir);
    try {
      assert.equal(await focusJson(sql, note.id), null);
    } finally {
      await sql.close();
    }
  });
});

test('dedup reuses a smart version until the recipe or manual focus changes', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-smart-dedup-'));
  const stack = await startLocalStack(dir, {
    upload: { chunkBytes: 8 * 1024 * 1024 },
    dedup: { mode: 'share' },
    smartCrop: smartOn,
  });
  let filesOpen = true;
  try {
    const image = await picture(320, 180);
    const first = await upload(stack.files, image);
    const second = await upload(stack.files, image);
    const sql = sqlOf(dir);
    let sharedKey = '';
    let manualKey = '';
    try {
      const ids = await sql.all<{ id: string; content_id: string | null }>(
        'SELECT id, content_id FROM files WHERE id IN (?, ?) ORDER BY id ASC',
        [first.id, second.id],
      );
      assert.equal(ids.length, 2);
      assert.ok(ids[0]?.content_id);
      assert.equal(ids[0]?.content_id, ids[1]?.content_id);
      const a = await variantsOf(sql, first.id);
      const b = await variantsOf(sql, second.id);
      const aSmart = a.find((row) => row.name === 'hd-smart');
      const bSmart = b.find((row) => row.name === 'hd-smart');
      assert.equal(aSmart?.status, 'ready');
      assert.equal(aSmart?.storage_key, bSmart?.storage_key);
      sharedKey = aSmart?.storage_key ?? '';
      assert.ok(sharedKey);

      const focused = await stack.files.setFocus(
        first.id,
        { x: 0.2, y: 0.8 },
        ctx,
      );
      assert.equal(focused.focus?.source, 'manual');
      const aManual = (await variantsOf(sql, first.id)).find(
        (row) => row.name === 'hd-smart',
      );
      const bStill = (await variantsOf(sql, second.id)).find(
        (row) => row.name === 'hd-smart',
      );
      assert.match(aManual?.recipe_id ?? '', /\/m\/0\.2000\/0\.8000$/);
      assert.notEqual(aManual?.storage_key, sharedKey);
      assert.equal(bStill?.storage_key, sharedKey);
      manualKey = aManual?.storage_key ?? '';
    } finally {
      await sql.close();
    }

    await stack.files.close();
    filesOpen = false;
    const again = reopenLocalFiles(dir, stack.emulatorUrl, {
      dedup: { mode: 'share' },
      smartCrop: { ...smartOn, ratioSet: '4:3' },
    });
    try {
      await again.reprocessFile(
        second.id,
        { smartCropOnly: true, onlyFailed: false },
        ctx,
      );
      const sql = sqlOf(dir);
      try {
        const aManual = (await variantsOf(sql, first.id)).find(
          (row) => row.name === 'hd-smart',
        );
        const bNext = (await variantsOf(sql, second.id)).find(
          (row) => row.name === 'hd-smart',
        );
        assert.match(aManual?.recipe_id ?? '', /\/m\/0\.2000\/0\.8000$/);
        assert.equal(aManual?.storage_key, manualKey);
        assert.match(bNext?.recipe_id ?? '', /4:3/);
        assert.equal(bNext?.recipe_id.includes('/m/'), false);
        assert.notEqual(bNext?.storage_key, sharedKey);
        assert.notEqual(bNext?.storage_key, manualKey);
      } finally {
        await sql.close();
      }
    } finally {
      await again.close();
    }
  } finally {
    if (filesOpen) await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('smart-crop backfill dry-run counts files and a second run writes nothing', async () => {
  await withStack({}, async ({ files }) => {
    const image = await picture(400, 300);
    await upload(files, image);
    const env = envFor(files);
    const dryLines: string[] = [];
    const dry = await runCli(
      [
        'smart-crop',
        'backfill',
        '--tenant',
        principal.tenantId,
        '--dry-run',
        '--json',
      ],
      env,
      {
        stdout: (line) => {
          dryLines.push(line);
        },
        stderr: () => undefined,
      },
    );
    assert.equal(dry, 0);
    const dryText = dryLines.join('');
    assert.match(dryText, /Dry run: 1 image file/);
    const dryReport = cliJson(dryText);
    assert.equal(dryReport.candidates, 1);
    assert.equal(dryReport.filled, 0);

    const wroteLines: string[] = [];
    const wrote = await runCli(
      ['smart-crop', 'backfill', '--tenant', principal.tenantId, '--json'],
      env,
      {
        stdout: (line) => {
          wroteLines.push(line);
        },
        stderr: () => undefined,
      },
    );
    assert.equal(wrote, 0);
    const wroteReport = cliJson(wroteLines.join(''));
    assert.equal(wroteReport.filled, 1);
    assert.equal(wroteReport.failed, 0);

    const againLines: string[] = [];
    const again = await runCli(
      ['smart-crop', 'backfill', '--tenant', principal.tenantId, '--json'],
      env,
      {
        stdout: (line) => {
          againLines.push(line);
        },
        stderr: () => undefined,
      },
    );
    assert.equal(again, 0);
    const againReport = cliJson(againLines.join(''));
    assert.equal(againReport.candidates, 0);
    assert.equal(againReport.filled, 0);
  });
});

test('bulk smartCropOnly retries a failed smart row and leaves the counterpart', async () => {
  await withStack({ smartCrop: smartOn }, async ({ dir, files }) => {
    const image = await picture(320, 180);
    const uploaded = await upload(files, image);
    const sql = sqlOf(dir);
    try {
      const before = await variantsOf(sql, uploaded.id);
      const hd = before.find((row) => row.name === 'hd');
      assert.equal(hd?.status, 'ready');
      await sql.run(
        `UPDATE variants SET status = 'failed' WHERE file_id = ? AND name = 'hd-smart'`,
        [uploaded.id],
      );
      const report = await files.bulk(
        {
          operation: 'reprocess',
          mode: 'sync',
          fileIds: [uploaded.id],
          params: { smartCropOnly: true },
        },
        ctx,
      );
      assert.equal('items' in report, true);
      if (!('items' in report)) return;
      assert.equal(report.failed, 0);
      const after = await variantsOf(sql, uploaded.id);
      const hdAfter = after.find((row) => row.name === 'hd');
      const smart = after.find((row) => row.name === 'hd-smart');
      assert.equal(hdAfter?.created_at, hd?.created_at);
      assert.equal(hdAfter?.checksum, hd?.checksum);
      assert.equal(smart?.status, 'ready');
    } finally {
      await sql.close();
    }
  });
});

test('an archive can request the HD-smart version', async () => {
  await withStack({ smartCrop: smartOn }, async ({ dir, files }) => {
    const image = await picture(320, 180);
    const uploaded = await upload(files, image, 'media-library');
    const sql = sqlOf(dir);
    try {
      const rows = await variantsOf(sql, uploaded.id);
      const smart = rows.find((row) => row.name === 'HD-smart');
      assert.equal(smart?.status, 'ready');
      const grant = await files.createArchive(
        {
          fileIds: [uploaded.id],
          version: 'HD-smart',
          baseUrl: 'http://localhost',
          includeManifest: false,
        },
        ctx,
      );
      assert.equal(grant.fileCount, 1);
      assert.equal(grant.skipped.length, 0);
      assert.equal(grant.totalBytes, smart?.bytes);
    } finally {
      await sql.close();
    }
  });
});

test('a smart version counts as version bytes and not quota', async () => {
  await withStack({ smartCrop: smartOn }, async ({ dir, files }) => {
    const image = await picture(320, 180);
    const uploaded = await upload(files, image);
    const usage = await files.getUsage(ctx, { fresh: true });
    const sql = sqlOf(dir);
    try {
      const rows = await variantsOf(sql, uploaded.id);
      const smart = rows.find((row) => row.name === 'hd-smart');
      assert.ok(smart && smart.bytes > 0);
      const versionBytes = rows.reduce((sum, row) => sum + row.bytes, 0);
      assert.equal(usage.quota.usedBytes, uploaded.bytes);
      assert.equal(usage.storage.versionBytes, versionBytes);
      assert.ok(usage.storage.versionBytes >= smart.bytes);
    } finally {
      await sql.close();
    }
  });
});

test('replace rewrites the smart row and a copy gets its own', async () => {
  await withStack({ smartCrop: smartOn }, async ({ dir, files }) => {
    const image = await picture(400, 300);
    const uploaded = await upload(files, image);
    const sql = sqlOf(dir);
    try {
      const before = (await variantsOf(sql, uploaded.id)).find(
        (row) => row.name === 'hd-smart',
      );
      assert.equal(before?.status, 'ready');
      const replaced = await files.transform(
        uploaded.id,
        {
          replace: true,
          operations: [{ op: 'image.resize', width: 220 }],
        },
        ctx,
      );
      assert.equal(replaced.fileId, uploaded.id);
      const after = (await variantsOf(sql, uploaded.id)).find(
        (row) => row.name === 'hd-smart',
      );
      assert.equal(after?.status, 'ready');
      assert.notEqual(after?.checksum, before?.checksum);

      const copied = await files.transform(
        uploaded.id,
        {
          replace: false,
          operations: [
            { op: 'image.crop', x: 0, y: 0, width: 200, height: 160 },
          ],
        },
        ctx,
      );
      assert.notEqual(copied.fileId, uploaded.id);
      const source = (await variantsOf(sql, uploaded.id)).find(
        (row) => row.name === 'hd-smart',
      );
      const created = (await variantsOf(sql, copied.fileId)).find(
        (row) => row.name === 'hd-smart',
      );
      assert.equal(source?.storage_key, after?.storage_key);
      assert.equal(created?.status, 'ready');
      assert.notEqual(created?.storage_key, source?.storage_key);
    } finally {
      await sql.close();
    }
  });
});

test('smart crop telemetry omits coordinates and file ids', async () => {
  const tracing = memoryTracing();
  const meters = memoryMetrics();
  const restore = installContextManager();
  try {
    await withStack(
      {
        smartCrop: smartOn,
        telemetry: {
          tracerProvider: tracing.provider,
          meterProvider: meters.provider,
        },
      },
      async ({ files }) => {
        const image = await picture(320, 180);
        const uploaded = await upload(files, image);
        const spans = tracing
          .spans()
          .filter((span) => span.name === 'filevora.processing.smart_crop');
        assert.ok(spans.length > 0);
        for (const span of spans) {
          assert.equal(
            privateLeak(
              span.attributes as Record<string, unknown>,
              uploaded.id,
            ),
            undefined,
          );
          assert.equal(
            span.attributes['filevora.processing.step'],
            'smart_crop',
          );
          assert.equal(
            typeof span.attributes['filevora.smart_crop.detector'],
            'string',
          );
        }
        const points = metricPoints(await meters.collect()).filter((point) =>
          point.name.startsWith('filevora.smart_crop.'),
        );
        assert.ok(
          points.some((point) => point.name === 'filevora.smart_crop.duration'),
        );
        assert.ok(
          points.some((point) => point.name === 'filevora.smart_crop.count'),
        );
        for (const point of points) {
          assert.equal(privateLeak(point.attributes, uploaded.id), undefined);
          assert.equal('x' in point.attributes, false);
          assert.equal('y' in point.attributes, false);
          assert.equal(
            typeof point.attributes['filevora.smart_crop.detector'],
            'string',
          );
          assert.equal(
            point.attributes['filevora.smart_crop.ratio'],
            undefined,
          );
        }
        const steps = metricPoints(await meters.collect()).filter(
          (point) =>
            point.name === 'filevora.processing.step.duration' &&
            point.attributes['filevora.processing.step'] === 'smart_crop',
        );
        assert.ok(steps.length > 0);
        for (const point of steps) {
          assert.equal(
            point.attributes['filevora.smart_crop.detector'],
            undefined,
          );
          assert.equal(privateLeak(point.attributes, uploaded.id), undefined);
        }
      },
    );
  } finally {
    restore();
    await tracing.shutdown();
    await meters.shutdown();
  }
});

test('a 32px image records smart_crop.skipped and stays ready', async () => {
  await withStack({ smartCrop: smartOn }, async ({ files }) => {
    const image = await picture(32, 32);
    const uploaded = await upload(files, image);
    assert.equal(uploaded.processingState, 'ready');
    const page = await files.listEvents(ctx, {
      fileId: uploaded.id,
      types: ['smart_crop.skipped'],
    });
    assert.equal(page.events.length, 1);
    const event = page.events[0];
    assert.ok(event);
    assert.equal(event.type, 'smart_crop.skipped');
    assert.equal(event.schemaVersion, 1);
    assert.equal(event.payload.fileId, uploaded.id);
    assert.equal(event.payload.reason, 'source-too-small');
    assert.equal(event.payload.box, undefined);
    assert.equal(event.payload.x, undefined);
    assert.equal(event.payload.y, undefined);
    assert.equal(
      (WEBHOOK_EVENT_NAMES as readonly string[]).includes('smart_crop.skipped'),
      false,
    );
    const record = await files.get(uploaded.id, ctx);
    assert.ok(record.variants.some((variant) => variant.name === 'hd'));
    assert.equal(
      record.variants.some((variant) => variant.name === 'hd-smart'),
      false,
    );
  });
});
