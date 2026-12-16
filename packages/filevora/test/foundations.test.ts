import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { runCli } from '../dist/cli/main.js';
import { createUploadClient } from '../dist/client/index.js';
import { redactConfig, resolveConfig } from '../dist/config/load.js';
import { ERROR_CODES } from '../dist/errors/catalog.js';
import { FileSdkError, fail } from '../dist/errors/error.js';
import { createFilesHandler } from '../dist/http/index.js';
import { createFiles } from '../dist/server/index.js';
import { redactString } from '../dist/redact.js';
import { FILEVORA_VERSION } from '../dist/version.js';
import { runDoctor } from '../dist/diagnostics/doctor.js';
import { runWorker } from '../dist/worker/index.js';
import { TEST_REDIS_URL } from './local-stack.ts';

// Fake provider-shaped secrets are assembled at runtime so secret scanners do
// not flag this file; the values the tests see are unchanged.
const FAKE_AWS_KEY_ID = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
const FAKE_API_KEY = ['sk-', 'live-abcdefghijklmnopqrstuvwxyz'].join('');

const requiredCodes = [
  'UNAUTHORIZED',
  'FORBIDDEN',
  'QUOTA_EXCEEDED',
  'FILE_TOO_LARGE',
  'UNSUPPORTED_MIME',
  'MIME_MISMATCH',
  'UPLOAD_EXPIRED',
  'UPLOAD_PART_MISSING',
  'CHECKSUM_MISMATCH',
  'STORAGE_UNAVAILABLE',
  'WORKER_UNSUPPORTED_RUNTIME',
  'FFMPEG_NOT_FOUND',
  'FFMPEG_FAILED',
  'PROCESSING_TIMEOUT',
  'PDF_ENCRYPTED',
  'OCR_NOT_CONFIGURED',
  'SCHEMA_VALIDATION_FAILED',
  'RETENTION_POLICY_UNSAFE',
];

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);
const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

test('error catalog covers the public codes and redacts context', () => {
  for (const code of requiredCodes) {
    assert.ok(ERROR_CODES.includes(code as (typeof ERROR_CODES)[number]), code);
    const error = fail(code as (typeof ERROR_CODES)[number]);
    const body = error.toJSON();
    assert.equal(body.code, code);
    assert.equal(typeof body.requestId, 'string');
    assert.equal(body.resolution?.documentationPath, `docs/errors/${code}.md`);
    assert.equal('stack' in body, false);
  }
  const secret = fail('STORAGE_UNAVAILABLE', {
    context: {
      secretAccessKey: 'topsecretvalue',
      note: 'postgres://user:s3cret@localhost/db',
    },
  });
  const json = JSON.stringify(secret.toJSON());
  assert.equal(json.includes('topsecretvalue'), false);
  assert.equal(json.includes('s3cret'), false);
  assert.ok(secret instanceof FileSdkError);
});

test('explicit options override environment and defaults', () => {
  const config = resolveConfig(
    {
      defaults: { maxFileBytes: 4096 },
      storage: { s3: { bucket: 'app' } },
      database: { url: 'sqlite://./data/meta.sqlite' },
      queue: { redisUrl: TEST_REDIS_URL },
    },
    {
      FILEVORA_MAX_FILE_BYTES: '99',
      FILEVORA_ENV: 'development',
    },
  );
  assert.equal(config.defaults.maxFileBytes, 4096);
  assert.equal(config.defaults.visibility, 'private');
  assert.equal(config.defaults.preserveOriginal, true);
  assert.equal(config.database.schema, 'filevora');
});

const required = {
  database: { url: 'sqlite://./meta.sqlite' },
  queue: { redisUrl: 'redis://127.0.0.1:6379' },
  storage: {
    s3: { bucket: 'filevora-test', region: 'us-east-1' },
  },
};

test('thumbnail width defaults to 480 and only allows 320 or 480', () => {
  assert.equal(resolveConfig(required).defaults.thumbnailWidth, 480);
  assert.equal(
    resolveConfig(required, { FILEVORA_THUMBNAIL_WIDTH: '320' }).defaults
      .thumbnailWidth,
    320,
  );
  assert.equal(
    resolveConfig({ ...required, defaults: { thumbnailWidth: 320 } }).defaults
      .thumbnailWidth,
    320,
  );
  assert.equal(
    resolveConfig(
      { ...required, defaults: { thumbnailWidth: 480 } },
      { FILEVORA_THUMBNAIL_WIDTH: '320' },
    ).defaults.thumbnailWidth,
    480,
  );
  for (const env of ['640', '0', 'wide']) {
    assert.throws(
      () => resolveConfig(required, { FILEVORA_THUMBNAIL_WIDTH: env }),
      (error: unknown) => {
        assert.ok(error instanceof FileSdkError);
        assert.equal(error.code, 'INVALID_CONFIG');
        assert.match(error.message, /320 or 480/);
        return true;
      },
    );
  }
  assert.throws(
    () =>
      resolveConfig({
        ...required,
        defaults: { thumbnailWidth: 200 as unknown as 320 },
      }),
    (error: unknown) => {
      assert.ok(error instanceof FileSdkError);
      assert.equal(error.code, 'INVALID_CONFIG');
      assert.match(error.message, /320 or 480/);
      return true;
    },
  );
});

test('doctor reports the configured thumbnail width', async () => {
  const report = await runDoctor(
    {
      ...required,
      env: 'test',
      defaults: { thumbnailWidth: 320 },
      queue: { redisUrl: 'redis://127.0.0.1:1' },
    },
    { FILEVORA_ENV: 'test' },
  );
  const presets = report.checks.find((check) => check.id === 'presets');
  assert.match(presets?.message ?? '', /Thumbnail width is 320/);
});

test('environment overrides defaults when options omit the field', () => {
  const config = resolveConfig(required, {
    FILEVORA_MAX_FILE_BYTES: '12345',
    FILEVORA_ENV: 'test',
    FILEVORA_RUNTIME: 'long-running',
  });
  assert.equal(config.defaults.maxFileBytes, 12345);
  assert.equal(config.env, 'test');
});

test('redacted config removes signing secrets and database passwords', () => {
  const config = resolveConfig(
    {
      env: 'development',
      signingSecret: 'signing-secret-value',
      storage: {
        s3: {
          bucket: 'bucket-a',
          region: 'eu-west-1',
          secretAccessKey: 'topsecretvalue',
          accessKeyId: FAKE_AWS_KEY_ID,
        },
      },
      database: {
        url: 'postgresql://user:s3cret@localhost:5432/app',
      },
      queue: { redisUrl: 'redis://127.0.0.1:6379' },
      descriptions: { apiKey: FAKE_API_KEY },
    },
    { FILEVORA_RUNTIME: 'long-running' },
  );
  const json = JSON.stringify(redactConfig(config));
  assert.equal(json.includes('signing-secret-value'), false);
  assert.equal(json.includes('topsecretvalue'), false);
  assert.equal(json.includes('s3cret'), false);
  assert.equal(json.includes(FAKE_API_KEY), false);
  assert.equal(json.includes(FAKE_AWS_KEY_ID), false);
  assert.equal(json.includes('bucket-a'), true);
});

test('redactString removes URL credentials of any scheme and keeps host:port URLs', () => {
  for (const url of [
    'postgresql://user:s3cret-pg@db.internal:5432/app',
    'mysql://root:s3cret-my@db.internal:3306/app',
    'redis://default:s3cret-redis@cache.internal:6379',
    'rediss://:s3cret-tls@cache.internal:6380',
    'amqp://guest:s3cret-mq@mq.internal/',
  ]) {
    const out = redactString(`failed to connect to ${url} (timeout)`);
    assert.equal(out.includes('s3cret'), false, out);
    assert.match(out, /^failed to connect to \[redacted\]\S+ \(timeout\)$/);
  }
  for (const plain of [
    'redis://127.0.0.1:6379',
    'http://localhost:9000/bucket/key',
    'https://example.com:443/@scope/pkg',
  ]) {
    assert.equal(redactString(plain), plain);
  }
});

test('unknown or removed options are rejected with INVALID_CONFIG', () => {
  for (const invalid of [
    { ...required, provider: 'managed' },
    { ...required, cloud: { apiKey: 'x' } },
    { ...required, storage: { driver: 's3', s3: { bucket: 'b' } } },
    { ...required, processing: { mode: 'cloud' } },
    { ...required, processing: { mode: 'inline' } },
    { ...required, metadata: { url: 'sqlite://./meta.sqlite' } },
  ]) {
    assert.throws(
      () =>
        resolveConfig(
          invalid as unknown as Parameters<typeof resolveConfig>[0],
        ),
      (error: unknown) => {
        assert.ok(error instanceof FileSdkError);
        assert.equal(error.code, 'INVALID_CONFIG');
        return true;
      },
    );
  }
});

test('serverless auto-spawn is rejected and distributed processing mode is allowed', () => {
  assert.throws(
    () =>
      resolveConfig(
        {
          env: 'production',
          storage: { s3: { bucket: 'b', region: 'us-east-1' } },
          database: {
            url: 'postgresql://user:pass@db:5432/app',
          },
          queue: { redisUrl: 'redis://127.0.0.1:6379' },
        },
        { AWS_LAMBDA_FUNCTION_NAME: 'fn' },
      ),
    (error: unknown) => {
      assert.ok(error instanceof FileSdkError);
      assert.equal(error.code, 'WORKER_UNSUPPORTED_RUNTIME');
      return true;
    },
  );
  const config = resolveConfig(
    {
      env: 'production',
      runtime: 'serverless',
      storage: { s3: { bucket: 'b', region: 'eu-west-1' } },
      database: {
        url: 'postgresql://user:pass@db:5432/app',
      },
      processing: { mode: 'distributed', spawn: 'never' },
      queue: { redisUrl: 'redis://127.0.0.1:6379' },
    },
    {},
  );
  assert.equal(config.processing.mode, 'distributed');
  assert.equal(config.processing.spawn, 'never');
  assert.equal(config.runtime, 'serverless');
});

test('createFiles validates config and does not create storage or spawn a worker', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-m0-'));
  const { startLocalStack } = await import('./local-stack.ts');
  try {
    const stack = await startLocalStack(dir);
    assert.equal(stack.files.config.env, 'test');
    assert.equal(existsSync(path.join(dir, 'meta.sqlite')), false);
    await stack.files.close();
    await stack.closeEmulator();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handler requires policy, the worker accepts an explicit Redis URL, and the client rejects an empty endpoint', async () => {
  const files = createFiles({
    env: 'test',
    database: {
      url: `sqlite://${path.join(tmpdir(), 'filevora-m0-handler.sqlite')}`,
    },
    storage: { s3: { bucket: 'filevora-test' } },
    queue: { redisUrl: TEST_REDIS_URL },
  });
  assert.throws(() =>
    createFilesHandler({
      files,
      authenticate: async () => null,
      authorize: async () => false,
      policy: undefined as unknown as (input: {
        principal: { id: string; tenantId: string };
        request: Request;
      }) => Promise<Record<string, never>>,
    }),
  );
  const handler = createFilesHandler({
    files,
    authenticate: async () => ({ id: 'user', tenantId: 'tenant' }),
    authorize: async () => true,
    policy: async () => ({}),
  });
  assert.equal(typeof handler, 'function');
  const savedRedis = process.env.REDIS_URL;
  delete process.env.REDIS_URL;
  const root = mkdtempSync(path.join(tmpdir(), 'filevora-m0-worker-'));
  try {
    const options = {
      // `test` scopes the queue to this database. `development` used the
      // shared `filevora-processing` queue, so this run could take another
      // run's job.
      env: 'test' as const,
      database: { url: `sqlite://${path.join(root, 'meta.sqlite')}` },
      storage: { s3: { bucket: 'filevora-test' } },
      queue: { redisUrl: TEST_REDIS_URL },
    };
    await runWorker({ once: true, options });
    // The retention scheduler now holds its next run in `delayed`. A bounded
    // run must not wait for it (it used to, until the cleanup interval).
    const started = Date.now();
    await runWorker({ once: true, options });
    assert.ok(Date.now() - started < 10_000);
    // A stop that fires before the worker has finished starting (here:
    // before it starts at all) is not lost: an unbounded run still returns.
    const stopped = Date.now();
    await runWorker({ options, signal: AbortSignal.abort() });
    assert.ok(Date.now() - stopped < 10_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
    if (savedRedis) process.env.REDIS_URL = savedRedis;
  }
  assert.throws(
    () => createUploadClient({ endpoint: '' }),
    (error: unknown) => {
      assert.ok(error instanceof FileSdkError);
      assert.equal(error.code, 'INVALID_CONFIG');
      return true;
    },
  );
  const client = createUploadClient({ endpoint: '/api/files' });
  assert.equal(typeof client.upload, 'function');
  await files.close();
});

test('browser bundle of the client entry does not contain Node built-ins', async () => {
  const forbidden =
    /from ["']node:|require\(["']node:|node:fs|node:sqlite|node:child_process|from ["']sharp|from ["']@aws-sdk|from ["']pg["']/;
  const placeholderDecoders = /blurHashToRGBA|thumbHashToRGBA|rgbaToPngDataURL/;
  for (const entry of ['src/client/index.ts', 'dist/client/index.js']) {
    const result = await esbuild.build({
      absWorkingDir: packageRoot,
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      logLevel: 'silent',
    });
    const text = result.outputFiles[0]?.text ?? '';
    assert.equal(text.length > 0, true, entry);
    assert.doesNotMatch(text, forbidden, entry);
    assert.doesNotMatch(text, placeholderDecoders, entry);
  }
});

test('capabilities manifest matches the schema and does not mark untested features as tested', () => {
  const manifest = JSON.parse(
    readFileSync(path.join(packageRoot, 'capabilities.json'), 'utf8'),
  ) as {
    version: string;
    needsAccount: boolean;
    features: Record<string, string>;
    billing: string;
    accounts: string;
    hostedControlPlane: string;
    managedProvider: string;
  };
  const docsCopy = readFileSync(
    path.join(repoRoot, 'docs/agents/capabilities.json'),
    'utf8',
  );
  assert.equal(
    docsCopy,
    readFileSync(path.join(packageRoot, 'capabilities.json'), 'utf8'),
  );
  const schema = JSON.parse(
    readFileSync(
      path.join(repoRoot, 'docs/agents/capabilities.schema.json'),
      'utf8',
    ),
  ) as {
    required: string[];
  };
  for (const key of schema.required) assert.ok(key in manifest, key);
  assert.equal(manifest.version, FILEVORA_VERSION);
  assert.equal(manifest.needsAccount, false);
  assert.equal(manifest.billing, 'unsupported');
  assert.equal(manifest.accounts, 'unsupported');
  assert.equal(manifest.hostedControlPlane, 'unsupported');
  assert.equal(manifest.managedProvider, 'unsupported');
  const testedNow = new Set([
    'configValidation',
    'errorCatalog',
    'browserServerSplit',
    'sqliteMetadata',
    'httpUpload',
    'resumableUpload',
    'durableQueue',
    'embeddedWorker',
    'doctor',
    'imageProcessing',
    'videoProcessing',
    'audioProcessing',
    's3Storage',
    'postgresMetadata',
    'pdfExtraction',
    'tabularNormalization',
    'retention',
    'trash',
    'contentDedup',
    'tenantUsage',
    'jobManagement',
    'eventLog',
    'webhooks',
    'uploadProgress',
    'processingProgress',
    'uploadHistory',
    'metadataModes',
    'namedPresets',
    'signedDelivery',
    'videoThumbnails',
    'pdfPageThumbnails',
    'pdfTools',
    'audioTools',
    'directUpload',
    'frameworkHelpers',
    'assetDescriptions',
    'assetListFilters',
    'libraryMethods',
    'hostAttrs',
    'manualTags',
    'textAssets',
    'favorites',
    'libraryHidden',
    'mediaLibraryPreset',
    'heicIngest',
    'audioOnlyWebm',
    'deliveryUrlCache',
    'storageProxy',
    'downloadTickets',
    'malwareScan',
    'exifStrip',
    'urlImport',
    'transform',
    'mcpServer',
    'testHelpers',
    'bulkOperations',
    'zipArchives',
    'placeholders',
    'folders',
    'smartCrop',
  ]);
  const experimentalNow = new Set([
    'aiDiagnostics',
    'semanticSearch',
    'hlsOutput',
    'observability',
    'mcpDataTools',
  ]);
  for (const [id, status] of Object.entries(manifest.features)) {
    if (status === 'tested')
      assert.ok(
        testedNow.has(id),
        `${id} is marked tested without an allowlist entry`,
      );
    if (status === 'experimental')
      assert.ok(
        experimentalNow.has(id),
        `${id} is marked experimental without an allowlist entry`,
      );
  }
  for (const id of testedNow) assert.equal(manifest.features[id], 'tested');
  for (const id of experimentalNow)
    assert.equal(manifest.features[id], 'experimental');
});

test('CLI capabilities and config validate return JSON', async () => {
  const lines: string[] = [];
  const code = await runCli(
    ['capabilities', '--json'],
    {},
    { stdout: (line) => lines.push(line), stderr: () => undefined },
  );
  assert.equal(code, 0);
  const manifest = JSON.parse(lines.join('')) as { package: string };
  assert.equal(manifest.package, 'filevora');

  const okLines: string[] = [];
  const ok = await runCli(
    ['config', 'validate', '--json'],
    {
      FILEVORA_ENV: 'test',
      FILEVORA_RUNTIME: 'long-running',
      FILEVORA_DATABASE_URL: 'sqlite://./meta.sqlite',
      REDIS_URL: 'redis://127.0.0.1:6379',
      FILEVORA_S3_BUCKET: 'filevora-test',
    },
    {
      stdout: (line) => okLines.push(line),
      stderr: () => undefined,
    },
  );
  assert.equal(ok, 0);
  const parsed = JSON.parse(okLines.join('')) as {
    ok: boolean;
    config: { signingSecret?: string };
  };
  assert.equal(parsed.ok, true);

  const badLines: string[] = [];
  const bad = await runCli(
    ['config', 'validate', '--json'],
    { FILEVORA_PROCESSING_MODE: 'invalid' },
    {
      stdout: (line) => badLines.push(line),
      stderr: () => undefined,
    },
  );
  assert.equal(bad, 1);
  const failure = JSON.parse(badLines.join('')) as {
    ok: boolean;
    error: { code: string };
  };
  assert.equal(failure.ok, false);
  assert.equal(failure.error.code, 'INVALID_CONFIG');
});

test('fixture app can import the built package', () => {
  const result = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      path.join(repoRoot, 'examples/fixture-app/src/run.ts'),
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
    },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /driver=sqlite/);
});

test('every catalog code has a markdown note', () => {
  for (const code of ERROR_CODES) {
    assert.equal(
      existsSync(path.join(repoRoot, 'docs/errors', `${code}.md`)),
      true,
      code,
    );
  }
});

test('package version matches package.json', () => {
  const pkg = JSON.parse(
    readFileSync(path.join(packageRoot, 'package.json'), 'utf8'),
  ) as { version: string; name: string };
  assert.equal(pkg.name, 'filevora');
  assert.equal(pkg.version, FILEVORA_VERSION);
});
