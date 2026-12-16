/**
 * Host FocusDetector on createFiles, and a subject box reused from the
 * description the host already requested. The crop path does not call Gemini.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../dist/config/load.js';
import { runDoctor } from '../dist/diagnostics/doctor.js';
import { descriptionPrompt, describeBytes } from '../dist/descriptions/run.js';
import { hostSql } from '../dist/metadata/host-sql.js';
import { openSqlite, type Sql } from '../dist/metadata/sqlite.js';
import { loadSharp } from '../dist/processors/image.js';
import { publishMediaLibrary } from '../dist/processors/media-library.js';
import { smartCropRunOptions } from '../dist/smart-crop/config.js';
import {
  runFocusChain,
  withDetectorOverrides,
} from '../dist/smart-crop/detectors/chain.js';
import { parseSubjectBox } from '../dist/smart-crop/subject-box.js';
import type { AnalysisImage, FocusDetector } from '../dist/smart-crop/types.js';
import { openStorage } from '../dist/storage/stage.js';
import type { Files } from '../dist/server/index.js';
import type { StorageDriver } from '../dist/types/index.js';
import { filesOptionsFromResolved } from '../dist/worker/supervisor.js';
import { startLocalStack } from './local-stack.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };

/** The description prompt before a subject box was added. Flag-off must match. */
const FLAG_OFF_PROMPT = [
  'MEDIA: image/png',
  'Describe this asset for a private media library.',
  'description_long is at most 3000 characters.',
  'description_short is at most 300 characters.',
  'tags use only these categories: subject, action, style, purpose, emotion.',
  'Image and video tags cover subject, action, style, purpose, and emotion.',
  'Purpose examples: family memory photo, landscape, artwork, advertising video, product shot, wedding, tutorial, screenshot.',
  'Emotion examples: joyful, scary, calm.',
  'Audio kind is music, sound-effects, or speech. Speech also gets a language tag (ISO code or name). Speech descriptions summarise what is said. Music and effects describe the sound.',
  'Text and PDF tags cover subject, purpose, and language. The descriptions are summaries.',
  'Lowercase the tags. At most 12 tags. Do not invent categories.',
].join(' ');

const BASE_ENV: Record<string, string> = {
  FILEVORA_ENV: 'test',
  FILEVORA_DATABASE_URL: 'sqlite://./smart-crop-descriptions.sqlite',
  REDIS_URL: 'redis://127.0.0.1:6379',
  FILEVORA_S3_BUCKET: 'smart-crop-descriptions',
};

const SUBJECT = { x: 0.2, y: 0.1, width: 0.4, height: 0.5 };

function dot(): AnalysisImage {
  return {
    width: 1,
    height: 1,
    data: new Uint8Array(4),
    sourceWidth: 1,
    sourceHeight: 1,
  };
}

function geminiText(
  subject: { x: number; y: number; width: number; height: number } | null,
) {
  return JSON.stringify({
    description_long: 'A hill in the frame.',
    description_short: 'A hill.',
    tags: [{ category: 'subject', tag: 'hill' }],
    ...(subject ? { subject } : {}),
  });
}

function countingFetch(
  state: { n: number; prompt: string; schemaKeys: string[] },
  subject: { x: number; y: number; width: number; height: number } | null,
): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    if (url.includes(':generateContent')) {
      state.n += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        contents?: Array<{ parts?: Array<{ text?: string }> }>;
        generationConfig?: {
          responseJsonSchema?: {
            properties?: Record<string, unknown>;
            required?: string[];
          };
        };
      };
      state.prompt = body.contents?.[0]?.parts?.[0]?.text ?? '';
      state.schemaKeys = Object.keys(
        body.generationConfig?.responseJsonSchema?.properties ?? {},
      );
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: geminiText(subject) }] } }],
        }),
        { status: 200 },
      );
    }
    if (init?.method === 'DELETE') return new Response(null, { status: 200 });
    return new Response(
      JSON.stringify({
        file: { name: 'files/abc', uri: 'https://gemini.example/abc' },
      }),
      { status: 200 },
    );
  };
}

async function picture(width: number, height: number): Promise<Uint8Array> {
  const sharp = await loadSharp();
  const raw = Buffer.alloc(width * height * 3, 40);
  return new Uint8Array(
    await sharp(raw, { raw: { width, height, channels: 3 } })
      .png()
      .toBuffer(),
  );
}

async function upload(files: Files, body: Uint8Array) {
  const session = await files.createUpload(
    {
      filename: 'photo.png',
      mimeType: 'image/png',
      bytes: body.byteLength,
      preset: 'media-library',
    },
    { principal },
  );
  await files.writePart(session.id, 1, body, { principal });
  return files.completeUpload(session.id, {}, { principal });
}

function openFile(dir: string) {
  return hostSql(openSqlite(path.join(dir, 'meta.sqlite')));
}

async function cropSource(
  sql: Sql,
  storage: StorageDriver,
  fileId: string,
  maxPixels: number,
  options: NonNullable<ReturnType<typeof smartCropRunOptions>>,
  calls: { n: number },
): Promise<string> {
  const row = await sql.get<{
    id: string;
    tenant_id: string;
    detected_mime: string | null;
    original_object_key: string | null;
    content_id: string | null;
    processing_state: string;
  }>(
    `SELECT id, tenant_id, detected_mime, original_object_key, content_id, processing_state
     FROM files WHERE id = ?`,
    [fileId],
  );
  assert.ok(row?.original_object_key);
  await withDetectorOverrides(
    {
      smartcrop: async () => {
        calls.n += 1;
        return { x: 0.11, y: 0.22, source: 'smartcrop' };
      },
    },
    () =>
      publishMediaLibrary(
        sql,
        storage,
        row,
        { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
        { timeoutMs: 30_000, maxPixels },
        true,
        undefined,
        options,
      ),
  );
  const smart = await sql.get<{ metadata_json: string | null }>(
    `SELECT metadata_json FROM variants WHERE file_id = ? AND name = 'HD-smart'`,
    [fileId],
  );
  assert.ok(smart?.metadata_json);
  const parsed = JSON.parse(smart.metadata_json) as {
    crop?: { focus?: { source?: string; x?: number; y?: number } };
  };
  assert.ok(parsed.crop?.focus?.source);
  return parsed.crop.focus.source;
}

test('flag-off description prompt is unchanged', async () => {
  assert.equal(descriptionPrompt('image/png'), FLAG_OFF_PROMPT);
  assert.equal(descriptionPrompt('image/png', false), FLAG_OFF_PROMPT);
  const extended = descriptionPrompt('image/png', true);
  assert.ok(extended.startsWith(`${FLAG_OFF_PROMPT} `));
  assert.match(extended, /\{ x, y, width, height \}/);

  const off = { n: 0, prompt: '', schemaKeys: [] as string[] };
  await describeBytes({
    apiKey: 'test-key',
    model: 'gemini-test',
    mime: 'image/png',
    bytes: new Uint8Array([1, 2, 3]),
    retryDelayMs: 0,
    fetchImpl: countingFetch(off, null),
  });
  assert.equal(off.prompt, FLAG_OFF_PROMPT);
  assert.equal(off.schemaKeys.includes('subject'), false);
  assert.equal(off.n, 1);

  const on = { n: 0, prompt: '', schemaKeys: [] as string[] };
  await describeBytes({
    apiKey: 'test-key',
    model: 'gemini-test',
    mime: 'image/png',
    bytes: new Uint8Array([1, 2, 3]),
    retryDelayMs: 0,
    subjectBox: true,
    fetchImpl: countingFetch(on, SUBJECT),
  });
  assert.equal(on.prompt, extended);
  assert.equal(on.schemaKeys.includes('subject'), true);
  assert.equal(on.n, 1);
});

test('a string detector overrides the env chain and a function does not replace it', () => {
  const byString = resolveConfig(
    { smartCrop: { detector: 'entropy' } },
    { ...BASE_ENV, FILEVORA_SMART_CROP_DETECTOR: 'faces,attention' },
  );
  assert.equal(byString.smartCrop.detector, 'entropy');
  assert.equal(byString.smartCrop.hostDetector, undefined);

  const host: FocusDetector = async () => ({
    x: 0.2,
    y: 0.4,
    source: 'entropy',
  });
  const byFunction = resolveConfig(
    { smartCrop: { enabled: true, detector: host } },
    { ...BASE_ENV, FILEVORA_SMART_CROP_DETECTOR: 'faces,attention' },
  );
  assert.equal(byFunction.smartCrop.detector, 'faces,attention');
  assert.equal(byFunction.smartCrop.hostDetector, host);
  const options = smartCropRunOptions(
    byFunction.smartCrop,
    'media-library',
    false,
  );
  assert.ok(options);
  assert.equal(typeof options.detectors[0], 'function');
  assert.deepEqual(options.detectors.slice(1), ['faces', 'attention']);
});

test('runFocusChain calls the host function first', async () => {
  let smartcrop = 0;
  const found = await runFocusChain({
    host: async () => ({ x: 0.2, y: 0.4, source: 'smartcrop' }),
    detectors: [
      async () => {
        smartcrop += 1;
        return { x: 0.9, y: 0.9, source: 'smartcrop' };
      },
    ],
    image: dot(),
    request: { width: 4, height: 4 },
  });
  assert.equal(smartcrop, 0);
  assert.equal(found?.source, 'host');
  assert.equal(found?.x, 0.2);
  assert.equal(found?.y, 0.4);

  const fell = await runFocusChain({
    host: async () => {
      throw new Error('host missed');
    },
    detectors: [async () => ({ x: 0.3, y: 0.6, source: 'attention' })],
    image: dot(),
    request: { width: 4, height: 4 },
  });
  assert.equal(fell?.source, 'attention');

  let next = 0;
  const missed = await runFocusChain({
    host: async () => null,
    detectors: [
      async () => {
        next += 1;
        return { x: 0.5, y: 0.5, source: 'entropy' };
      },
    ],
    image: dot(),
    request: { width: 4, height: 4 },
  });
  assert.equal(next, 1);
  assert.equal(missed?.source, 'entropy');
});

test('parseSubjectBox rejects an invalid box', () => {
  assert.deepEqual(parseSubjectBox(SUBJECT), SUBJECT);
  assert.equal(parseSubjectBox({ x: 2, y: 0, width: 0.2, height: 0.2 }), null);
  assert.equal(
    parseSubjectBox({ x: 0.2, y: 0.2, width: 0, height: 0.2 }),
    null,
  );
  assert.equal(
    parseSubjectBox({ x: 0.8, y: 0.1, width: 0.3, height: 0.2 }),
    null,
  );
  assert.equal(parseSubjectBox('0.5'), null);
});

test('a host function point is source host and smartcrop is not called', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-smart-host-'));
  const calls = { n: 0 };
  const host: FocusDetector = async () => ({
    x: 0.25,
    y: 0.75,
    source: 'entropy',
  });
  const stack = await startLocalStack(dir, {
    upload: { chunkBytes: 8 * 1024 * 1024 },
    smartCrop: {
      enabled: true,
      detector: host,
      versions: { 'media-library': ['HD'] },
    },
  });
  try {
    const body = await picture(320, 180);
    const uploaded = await withDetectorOverrides(
      {
        smartcrop: async () => {
          calls.n += 1;
          return { x: 0.1, y: 0.1, source: 'smartcrop' };
        },
      },
      () => upload(stack.files, body),
    );
    assert.equal(calls.n, 0);
    const sql = openFile(dir);
    try {
      const smart = await sql.get<{
        metadata_json: string | null;
        recipe_id: string;
      }>(
        `SELECT metadata_json, recipe_id FROM variants WHERE file_id = ? AND name = 'HD-smart'`,
        [uploaded.id],
      );
      assert.ok(smart?.metadata_json);
      const crop = JSON.parse(smart.metadata_json) as {
        crop?: { focus?: { source?: string; x?: number; y?: number } };
      };
      assert.equal(crop.crop?.focus?.source, 'host');
      assert.equal(crop.crop?.focus?.x, 0.25);
      assert.equal(crop.crop?.focus?.y, 0.75);
      assert.equal(
        smart.recipe_id,
        'smart-crop/v1/16:9/0.25/host,smartcrop,attention',
      );
    } finally {
      await sql.close();
    }
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a host function that throws falls through to smartcrop', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-smart-host-throw-'));
  const calls = { n: 0 };
  const host: FocusDetector = async () => {
    throw new Error('host detector failed');
  };
  const stack = await startLocalStack(dir, {
    upload: { chunkBytes: 8 * 1024 * 1024 },
    smartCrop: {
      enabled: true,
      detector: host,
      versions: { 'media-library': ['HD'] },
    },
  });
  try {
    const body = await picture(320, 180);
    const uploaded = await withDetectorOverrides(
      {
        smartcrop: async () => {
          calls.n += 1;
          return { x: 0.4, y: 0.6, source: 'smartcrop' };
        },
      },
      () => upload(stack.files, body),
    );
    assert.equal(calls.n, 1);
    const sql = openFile(dir);
    try {
      const smart = await sql.get<{ metadata_json: string | null }>(
        `SELECT metadata_json FROM variants WHERE file_id = ? AND name = 'HD-smart'`,
        [uploaded.id],
      );
      assert.ok(smart?.metadata_json);
      const crop = JSON.parse(smart.metadata_json) as {
        crop?: { focus?: { source?: string } };
      };
      assert.equal(crop.crop?.focus?.source, 'smartcrop');
    } finally {
      await sql.close();
    }
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a stored description box is source descriptions with no extra Gemini call', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-smart-desc-'));
  const isolated = { n: 0, prompt: '', schemaKeys: [] as string[] };
  const live = { n: 0, prompt: '', schemaKeys: [] as string[] };
  await describeBytes({
    apiKey: 'test-key',
    model: 'gemini-test',
    mime: 'image/png',
    bytes: new Uint8Array([1, 2, 3]),
    retryDelayMs: 0,
    subjectBox: true,
    fetchImpl: countingFetch(isolated, SUBJECT),
  });
  assert.equal(isolated.n, 1);

  const stack = await startLocalStack(dir, {
    upload: { chunkBytes: 8 * 1024 * 1024 },
    descriptions: {
      enabled: true,
      apiKey: 'test-key',
      retryDelayMs: 0,
      fetchImpl: countingFetch(live, SUBJECT),
    },
    smartCrop: { enabled: false, useDescriptions: true },
  });
  const storage = await openStorage(stack.files.config.storage);
  const sql = hostSql(openSqlite(path.join(dir, 'meta.sqlite')));
  try {
    const body = await picture(320, 180);
    const uploaded = await upload(stack.files, body);
    assert.equal(live.n, isolated.n);
    assert.ok(live.prompt.startsWith(`${FLAG_OFF_PROMPT} `));
    const stored = await sql.get<{ description_subject_json: string | null }>(
      'SELECT description_subject_json FROM files WHERE id = ?',
      [uploaded.id],
    );
    assert.deepEqual(
      JSON.parse(stored?.description_subject_json ?? 'null'),
      SUBJECT,
    );

    const calls = { n: 0 };
    const source = await cropSource(
      sql,
      storage,
      uploaded.id,
      stack.files.config.processing.imageMaxPixels,
      {
        enabled: true,
        ratioSet: '16:9',
        minTrim: 0.25,
        detectors: ['smartcrop', 'attention'],
        versions: ['HD'],
        useDescriptions: true,
        descriptionsEnabled: true,
      },
      calls,
    );
    assert.equal(source, 'descriptions');
    assert.equal(calls.n, 0);
    assert.equal(live.n, isolated.n);
  } finally {
    await sql.close();
    await storage.close?.();
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('useDescriptions false ignores a stored box', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-smart-desc-off-'));
  const stack = await startLocalStack(dir, {
    upload: { chunkBytes: 8 * 1024 * 1024 },
    smartCrop: { enabled: false, useDescriptions: false },
  });
  const storage = await openStorage(stack.files.config.storage);
  const sql = hostSql(openSqlite(path.join(dir, 'meta.sqlite')));
  try {
    const uploaded = await upload(stack.files, await picture(320, 180));
    await sql.run(
      'UPDATE files SET description_subject_json = ? WHERE id = ?',
      [JSON.stringify(SUBJECT), uploaded.id],
    );
    const calls = { n: 0 };
    const source = await cropSource(
      sql,
      storage,
      uploaded.id,
      stack.files.config.processing.imageMaxPixels,
      {
        enabled: true,
        ratioSet: '16:9',
        minTrim: 0.25,
        detectors: ['smartcrop', 'attention'],
        versions: ['HD'],
        useDescriptions: false,
        descriptionsEnabled: true,
      },
      calls,
    );
    assert.equal(source, 'smartcrop');
    assert.equal(calls.n, 1);

    const other = await upload(stack.files, await picture(300, 200));
    await sql.run(
      'UPDATE files SET description_subject_json = ? WHERE id = ?',
      [JSON.stringify(SUBJECT), other.id],
    );
    const skipped = { n: 0 };
    const withoutDescriptions = await cropSource(
      sql,
      storage,
      other.id,
      stack.files.config.processing.imageMaxPixels,
      {
        enabled: true,
        ratioSet: '16:9',
        minTrim: 0.25,
        detectors: ['smartcrop', 'attention'],
        versions: ['HD'],
        useDescriptions: true,
        descriptionsEnabled: false,
      },
      skipped,
    );
    assert.equal(withoutDescriptions, 'smartcrop');
    assert.equal(skipped.n, 1);
  } finally {
    await sql.close();
    await storage.close?.();
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('useDescriptions true with no stored box uses the local detector and does not call Gemini', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-smart-desc-miss-'));
  const live = { n: 0, prompt: '', schemaKeys: [] as string[] };
  const stack = await startLocalStack(dir, {
    upload: { chunkBytes: 8 * 1024 * 1024 },
    descriptions: {
      enabled: false,
      apiKey: 'test-key',
      retryDelayMs: 0,
      fetchImpl: countingFetch(live, null),
    },
    smartCrop: { enabled: false, useDescriptions: true },
  });
  const storage = await openStorage(stack.files.config.storage);
  const sql = hostSql(openSqlite(path.join(dir, 'meta.sqlite')));
  try {
    const uploaded = await upload(stack.files, await picture(320, 180));
    const calls = { n: 0 };
    const source = await cropSource(
      sql,
      storage,
      uploaded.id,
      stack.files.config.processing.imageMaxPixels,
      {
        enabled: true,
        ratioSet: '16:9',
        minTrim: 0.25,
        detectors: ['smartcrop', 'attention'],
        versions: ['HD'],
        useDescriptions: true,
        descriptionsEnabled: true,
      },
      calls,
    );
    assert.equal(source, 'smartcrop');
    assert.equal(calls.n, 1);
    assert.equal(live.n, 0);

    const invalid = await upload(stack.files, await picture(280, 180));
    await sql.run(
      'UPDATE files SET description_subject_json = ? WHERE id = ?',
      [JSON.stringify({ x: 2, y: 0, width: 0.2, height: 0.2 }), invalid.id],
    );
    const invalidCalls = { n: 0 };
    const invalidSource = await cropSource(
      sql,
      storage,
      invalid.id,
      stack.files.config.processing.imageMaxPixels,
      {
        enabled: true,
        ratioSet: '16:9',
        minTrim: 0.25,
        detectors: ['smartcrop', 'attention'],
        versions: ['HD'],
        useDescriptions: true,
        descriptionsEnabled: true,
      },
      invalidCalls,
    );
    assert.equal(invalidSource, 'smartcrop');
    assert.equal(invalidCalls.n, 1);
    assert.equal(live.n, 0);
  } finally {
    await sql.close();
    await storage.close?.();
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor skips the faces warning when a host function is registered', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-smart-doctor-'));
  const stack = await startLocalStack(dir, {
    upload: { chunkBytes: 8 * 1024 * 1024 },
  });
  try {
    const host: FocusDetector = async () => ({
      x: 0.5,
      y: 0.5,
      source: 'host',
    });
    const base = filesOptionsFromResolved(stack.files.config);
    const env = {
      ...process.env,
      FILEVORA_SMART_CROP_DETECTOR: 'faces,attention',
      FILEVORA_SMART_CROP_ENABLED: 'true',
    };
    const withHost = await runDoctor(
      {
        ...base,
        smartCrop: {
          enabled: true,
          detector: host,
          ratioSet: '16:9',
          minTrim: 0.25,
        },
      },
      env,
    );
    const passed = withHost.checks.find((check) => check.id === 'smart-crop');
    assert.ok(passed);
    assert.equal(passed.status, 'pass');
    assert.equal(passed.code, 'OK');
    assert.doesNotMatch(passed.message, /face model/i);

    const without = await runDoctor(
      {
        ...base,
        smartCrop: {
          enabled: true,
          detector: 'faces,attention',
          ratioSet: '16:9',
          minTrim: 0.25,
        },
      },
      env,
    );
    const warned = without.checks.find((check) => check.id === 'smart-crop');
    assert.ok(warned);
    assert.equal(warned.status, 'warn');
    assert.equal(warned.code, 'DOCTOR_SMART_CROP_FACES');
    assert.match(warned.message, /face model/i);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
