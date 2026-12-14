import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { redactConfig, resolveConfig } from '../dist/config/load.js';
import { ENV_OPTION_MAP, filesOptionsSchema } from '../dist/config/schema.js';
import { FileSdkError } from '../dist/errors/error.js';

const BASE_ENV = {
  FILEVORA_ENV: 'test',
  FILEVORA_DATABASE_URL: 'sqlite://./hls-config.sqlite',
  REDIS_URL: 'redis://127.0.0.1:6379',
  FILEVORA_S3_BUCKET: 'hls-config',
};

function invalid(error: unknown): boolean {
  return error instanceof FileSdkError && error.code === 'INVALID_CONFIG';
}

test('HLS env vars are experimental and map to hls options', () => {
  for (const [key, entry] of Object.entries(ENV_OPTION_MAP)) {
    if (!key.startsWith('FILEVORA_HLS_')) continue;
    assert.equal(entry.experimental, true, key);
    assert.match(entry.option, /^hls\./);
  }
  const resolved = resolveConfig(
    {},
    {
      ...BASE_ENV,
      FILEVORA_HLS_RENDITIONS: '720, 360',
      FILEVORA_HLS_SEGMENT_SECONDS: '4',
      FILEVORA_HLS_SEGMENT_DELIVERY: 'proxy',
      FILEVORA_HLS_URL_TTL_SECONDS: '7200',
      FILEVORA_HLS_SEGMENT_URL_TTL_SECONDS: '120',
      FILEVORA_HLS_BITRATES: '{"720":3000000,"540":1500000}',
    },
  );
  assert.deepEqual(resolved.hls.defaultRenditions, [360, 720]);
  assert.equal(resolved.hls.segmentSeconds, 4);
  assert.equal(resolved.hls.segmentDelivery, 'proxy');
  assert.equal(resolved.hls.urlTtlSeconds, 7200);
  assert.equal(resolved.hls.segmentUrlTtlSeconds, 120);
  assert.equal(resolved.hls.bitrates['720'], 3_000_000);
  assert.equal(resolved.hls.bitrates['540'], 1_500_000);
  assert.equal(resolved.hls.bitrates['1080'], 5_000_000);
});

test('explicit hls options override the environment', () => {
  const resolved = resolveConfig(
    { hls: { segmentSeconds: 8, defaultRenditions: [480] } },
    { ...BASE_ENV, FILEVORA_HLS_SEGMENT_SECONDS: '4' },
  );
  assert.equal(resolved.hls.segmentSeconds, 8);
  assert.deepEqual(resolved.hls.defaultRenditions, [480]);
});

test('FILEVORA_HLS_RENDITIONS rejects non-integers and out-of-range values', () => {
  for (const value of ['360,abc', '360,720.5', ',', '100', '361', '2200']) {
    assert.throws(
      () => resolveConfig({}, { ...BASE_ENV, FILEVORA_HLS_RENDITIONS: value }),
      invalid,
      value,
    );
  }
  assert.throws(
    () =>
      resolveConfig({}, { ...BASE_ENV, FILEVORA_HLS_RENDITIONS: '360,360' }),
    invalid,
  );
  assert.throws(
    () =>
      resolveConfig(
        {},
        {
          ...BASE_ENV,
          FILEVORA_HLS_RENDITIONS: '144,240,360,480,720,1080,1440',
        },
      ),
    invalid,
  );
});

test('FILEVORA_HLS_BITRATES errors name the variable, never the value', () => {
  const secretish = '{"720": "not-a-number-s3cr3t"}';
  for (const value of ['{not json s3cr3t', '[1,2]', secretish]) {
    assert.throws(
      () => resolveConfig({}, { ...BASE_ENV, FILEVORA_HLS_BITRATES: value }),
      (error: unknown) => {
        assert.ok(invalid(error));
        const text = `${(error as Error).message} ${JSON.stringify(error)}`;
        assert.match(text, /FILEVORA_HLS_BITRATES/);
        assert.equal(text.includes('s3cr3t'), false);
        return true;
      },
    );
  }
  for (const value of ['{"720":50}', '{"abc":1000000}']) {
    assert.throws(
      () => resolveConfig({}, { ...BASE_ENV, FILEVORA_HLS_BITRATES: value }),
      invalid,
    );
  }
});

test('segment URL TTL must not exceed the HLS URL TTL', () => {
  assert.throws(
    () =>
      resolveConfig(
        {},
        {
          ...BASE_ENV,
          FILEVORA_HLS_URL_TTL_SECONDS: '600',
          FILEVORA_HLS_SEGMENT_URL_TTL_SECONDS: '900',
        },
      ),
    invalid,
  );
  assert.throws(
    () => resolveConfig({ hls: { urlTtlSeconds: 86_401 } }, BASE_ENV),
    invalid,
  );
  assert.throws(
    () => resolveConfig({ hls: { segmentSeconds: 1 } }, BASE_ENV),
    invalid,
  );
  assert.throws(
    () =>
      resolveConfig(
        // @ts-expect-error unknown keys are rejected by the strict schema
        { hls: { segmentFormat: 'ts' } },
        BASE_ENV,
      ),
    invalid,
  );
});

test('redactConfig keeps the hls section', () => {
  const resolved = resolveConfig({}, BASE_ENV);
  const redacted = redactConfig(resolved) as { hls?: Record<string, unknown> };
  assert.ok(redacted.hls);
  assert.deepEqual(redacted.hls.defaultRenditions, [360, 480, 720, 1080]);
  assert.equal(redacted.hls.segmentDelivery, 'redirect');
});

test('schemas/config.schema.json describes the hls options like the Zod schema', () => {
  const schema = JSON.parse(
    readFileSync(
      new URL('../schemas/config.schema.json', import.meta.url),
      'utf8',
    ),
  ) as { properties: Record<string, { properties?: Record<string, unknown> }> };
  // Every FilesOptions group is in the JSON Schema (it is hand-written).
  assert.deepEqual(
    Object.keys(schema.properties).sort(),
    Object.keys(filesOptionsSchema.shape).sort(),
  );
  const hls = filesOptionsSchema.shape.hls.unwrap();
  assert.deepEqual(
    Object.keys(schema.properties.hls?.properties ?? {}).sort(),
    Object.keys(hls.shape).sort(),
  );
});
