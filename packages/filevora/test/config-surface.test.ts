import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveConfig, resolveMcpConfig } from '../dist/config/load.js';
import {
  ENV_OPTION_MAP,
  envSchema,
  type EnvVarKey,
} from '../dist/config/schema.js';
import { runDoctor } from '../dist/diagnostics/doctor.js';
import { readManifest } from '../dist/manifest/index.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..', '..', '..');

const LEGACY_PREFIX = ['FILES', ''].join('_');

type ManifestCatalog = {
  env: Array<{ key: string; option: string }>;
  config: Array<{ key: string; type: string }>;
};

function readPath(obj: unknown, dottedPath: string): unknown {
  let current: unknown = obj;
  for (const segment of dottedPath.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

const SAMPLE_ENV_VALUES: Record<EnvVarKey, string> = {
  FILEVORA_ENV: 'test',
  FILEVORA_RUNTIME: 'long-running',
  FILEVORA_SINGLE_HOST_ACK: 'true',
  FILEVORA_CONFIG_STRICT: 'true',
  FILEVORA_PUBLIC_BASE_URL: 'https://files.example.test',
  FILEVORA_SIGNING_SECRET: 'sample-signing-secret-0123456789',
  FILEVORA_DATABASE_URL: 'sqlite://./sample-config-surface.sqlite',
  FILEVORA_DATABASE_SCHEMA: 'custom_schema',
  FILEVORA_AUTO_MIGRATE: 'false',
  REDIS_URL: 'redis://127.0.0.1:16379',
  FILEVORA_JOB_MAX_ATTEMPTS: '5',
  FILEVORA_JOB_LEASE_SECONDS: '90',
  FILEVORA_JOB_TIMEOUT_SECONDS: '120',
  FILEVORA_JOB_BACKOFF_BASE_MS: '500',
  FILEVORA_S3_BUCKET: 'sample-bucket',
  FILEVORA_S3_REGION: 'eu-west-1',
  FILEVORA_S3_ENDPOINT: 'http://127.0.0.1:19200',
  FILEVORA_S3_ACCESS_KEY_ID: 'sample-access-key',
  FILEVORA_S3_SECRET_ACCESS_KEY: 'sample-secret-key',
  FILEVORA_S3_SESSION_TOKEN: 'sample-session-token',
  FILEVORA_S3_FORCE_PATH_STYLE: 'true',
  FILEVORA_S3_MULTIPART_THRESHOLD_BYTES: '8388608',
  FILEVORA_S3_PART_SIZE_BYTES: '5242880',
  FILEVORA_S3_UPLOAD_GRANT_TTL_SECONDS: '600',
  FILEVORA_S3_SIGNED_URL_TTL_SECONDS: '300',
  FILEVORA_PROCESSING_MODE: 'sync',
  FILEVORA_WORKER_AUTOSPAWN: 'false',
  FILEVORA_WORKER_CONCURRENCY: '3',
  FILEVORA_WORKER_TEMP_DIR: '/tmp/filevora-sample',
  FILEVORA_WORKER_TEMP_MAX_BYTES: '104857600',
  FILEVORA_WORKER_SHUTDOWN_GRACE_MS: '1500',
  FILEVORA_FFMPEG_PATH: '/usr/local/bin/ffmpeg',
  FILEVORA_FFPROBE_PATH: '/usr/local/bin/ffprobe',
  FILEVORA_VIDEO_MAX_DURATION_SECONDS: '600',
  FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT: '720',
  FILEVORA_IMAGE_MAX_PIXELS: '10000000',
  FILEVORA_UPLOAD_CHUNK_BYTES: '1048576',
  FILEVORA_UPLOAD_TTL_SECONDS: '7200',
  FILEVORA_DELIVERY_URL_TTL_SECONDS: '600',
  FILEVORA_ACCESS_LOGGING_ENABLED: 'true',
  FILEVORA_DELIVERY_URL_CACHE_ENABLED: 'false',
  FILEVORA_DELIVERY_URL_CACHE_TTL_SECONDS: '120',
  FILEVORA_RETENTION_ENABLED: 'true',
  FILEVORA_RETENTION_MAX_AGE_DAYS: '30',
  FILEVORA_UNUSED_RETENTION_DAYS: '14',
  FILEVORA_INACTIVITY_EVIDENCE: 'url-issued',
  FILEVORA_RETENTION_GRACE_DAYS: '3',
  FILEVORA_CLEANUP_INTERVAL_MINUTES: '30',
  FILEVORA_TRASH_ENABLED: 'true',
  FILEVORA_TRASH_RETENTION_DAYS: '14',
  FILEVORA_USAGE_CACHE_TTL_SECONDS: '60',
  FILEVORA_JOB_HISTORY_DAYS: '45',
  FILEVORA_JOB_FAILED_RETENTION_DAYS: '10',
  FILEVORA_EVENTS_RETENTION_DAYS: '14',
  FILEVORA_EVENTS_MAX_WAIT_SECONDS: '20',
  FILEVORA_DIAGNOSTICS_AI_ENABLED: 'true',
  FILEVORA_DIAGNOSTICS_AI_PROVIDER: 'gemini',
  FILEVORA_DIAGNOSTICS_AI_MODEL: 'gemini-2.5-flash',
  FILEVORA_DIAGNOSTICS_AI_REDACT: 'true',
  FILEVORA_DIAGNOSTICS_AI_MAX_COST_USD: '0.25',
  FILEVORA_EXIF_STRIP: 'all',
  FILEVORA_TYPE_MAX_BYTES: '{"image/*":10485760}',
  FILEVORA_MALWARE_SCAN: 'clamav',
  FILEVORA_CLAMAV_HOST: '127.0.0.1',
  FILEVORA_CLAMAV_PORT: '3311',
  FILEVORA_REMOTE_ALLOW_PRIVATE: 'true',
  FILEVORA_REMOTE_HOST_ALLOW: 'example.com',
  FILEVORA_REMOTE_HOST_DENY: 'blocked.example.com',
  FILEVORA_REMOTE_ALLOWED_PORTS: '80,443',
  FILEVORA_REMOTE_MAX_BYTES: '10485760',
  FILEVORA_REMOTE_MAX_REDIRECTS: '2',
  FILEVORA_REMOTE_TIMEOUT_MS: '15000',
  FILEVORA_REMOTE_CONNECT_TIMEOUT_MS: '5000',
  FILEVORA_WEBHOOK_URL: 'https://hooks.example.test/filevora',
  FILEVORA_WEBHOOK_SECRET: 'sample-webhook-secret-0123456789',
  FILEVORA_WEBHOOKS_ALLOW_LOOPBACK: 'false',
  FILEVORA_MAX_FILE_BYTES: '52428800',
  FILEVORA_MAX_FILES_PER_BATCH: '5',
  FILEVORA_TENANT_QUOTA_BYTES: '1073741824',
  FILEVORA_ALLOWED_MIME_TYPES: 'image/png,image/jpeg',
  FILEVORA_KEEP_ORIGINAL: 'false',
  FILEVORA_ALLOW_PUBLIC_FILES: 'true',
  FILEVORA_FOLDERS: 'false',
  FILEVORA_DEFAULT_VISIBILITY: 'public',
  FILEVORA_DEFAULT_PRESET: 'media-library',
  FILEVORA_DEDUP_MODE: 'off',
  FILEVORA_DEDUP_SCOPE: 'owner',
  FILEVORA_DEDUP_INSTANT_UPLOAD: 'false',
  FILEVORA_DEDUP_DISCLOSE: 'false',
  FILEVORA_DEDUP_REUSE_DESCRIPTIONS: 'true',
  FILEVORA_BULK_MAX_SYNC_ITEMS: '100',
  FILEVORA_BULK_MAX_ITEMS: '10000',
  FILEVORA_BULK_CONCURRENCY: '8',
  FILEVORA_ARCHIVE_MAX_FILES: '1000',
  FILEVORA_ARCHIVE_MAX_BYTES: '10737418240',
  FILEVORA_ARCHIVE_MAX_CONCURRENT: '2',
  FILEVORA_ARCHIVE_URL_TTL_SECONDS: '900',
  FILEVORA_ARCHIVE_PREPARED_TTL_HOURS: '24',
  FILEVORA_PLACEHOLDERS_ENABLED: 'true',
  FILEVORA_PLACEHOLDER_FORMATS: 'thumbhash,blurhash',
  FILEVORA_PLACEHOLDER_DOMINANT_COLOR: 'true',
  FILEVORA_PLACEHOLDER_PALETTE: 'false',
  FILEVORA_PLACEHOLDER_PDF: 'existing',
  FILEVORA_PLACEHOLDER_INLINE_MAX_BYTES: '5242880',
  FILEVORA_SMART_CROP_ENABLED: 'false',
  FILEVORA_SMART_CROP_RATIO_SET: '4:3',
  FILEVORA_SMART_CROP_MIN_TRIM: '0.25',
  FILEVORA_SMART_CROP_DETECTOR: 'entropy,attention',
  FILEVORA_SMART_CROP_VERSIONS:
    'media-library=HD,SD;web-optimized=hd,thumbnail',
  FILEVORA_SMART_CROP_USE_DESCRIPTIONS: 'false',
  FILEVORA_THUMBNAIL_WIDTH: '320',
  FILEVORA_PRESETS:
    '{"square-100":{"family":"image","operations":[{"op":"image.resize","width":100,"height":100}]}}',
  FILEVORA_DESCRIBE_FILES: 'true',
  FILEVORA_GEMINI_API_KEY: 'sample-gemini-api-key',
  FILEVORA_GEMINI_MODEL: 'gemini-2.5-flash',
  FILEVORA_DESCRIBE_VIDEO_HEIGHT: '360',
  FILEVORA_EMBEDDING_MODEL: 'gemini-embedding-2',
  FILEVORA_EMBEDDING_DIMENSIONS: '1536',
  FILEVORA_SEMANTIC_SEARCH_MIN_SCORE: '0.7',
  FILEVORA_SEMANTIC_SEARCH_MAX_RESULTS: '50',
  FILEVORA_HLS_RENDITIONS: '360,720',
  FILEVORA_HLS_SEGMENT_SECONDS: '4',
  FILEVORA_HLS_SEGMENT_DELIVERY: 'proxy',
  FILEVORA_HLS_URL_TTL_SECONDS: '7200',
  FILEVORA_HLS_SEGMENT_URL_TTL_SECONDS: '120',
  FILEVORA_HLS_BITRATES: '{"720":3000000}',
  FILEVORA_OTEL_ENABLED: 'false',
  FILEVORA_OTEL_RECORD_IDS: 'false',
  FILEVORA_OTEL_RECORD_TENANT: 'true',
  FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE: 'true',
  FILEVORA_OTEL_SEGMENT_SPANS: 'true',
  FILEVORA_OTEL_PROPAGATE_WEBHOOKS: 'true',
  FILEVORA_TELEMETRY_SETUP: './otel-setup.mjs',
  FILEVORA_MCP_TENANT: 'tenant-mcp',
  FILEVORA_MCP_PRINCIPAL: 'agent-1',
  FILEVORA_MCP_OWNER: 'owner-1',
  FILEVORA_MCP_SCOPES: 'read,write',
  FILEVORA_MCP_MAX_URL_TTL_SECONDS: '600',
  FILEVORA_MCP_ALLOWED_ORIGINS: 'https://app.example.test',
  FILEVORA_MCP_RATE_LIMIT_PER_MINUTE: '60',
  FILEVORA_MCP_LIMITS_ON_REDIS_ERROR: 'deny',
  FILEVORA_MCP_UPLOAD_ROOT: '/tmp/filevora-mcp-uploads',
  FILEVORA_MCP_MAX_RESULTS: '20',
  FILEVORA_MCP_MAX_CONCURRENT_OPERATIONS: '4',
  FILEVORA_MCP_MAX_TEXT_BYTES: '4096',
  FILEVORA_MCP_MAX_UPLOAD_BYTES: '1048576',
};

test('hls config defaults when unset', () => {
  const resolved = resolveConfig(
    {
      database: { url: 'sqlite://./hls-defaults.sqlite' },
      queue: { redisUrl: 'redis://127.0.0.1:6379' },
      storage: { s3: { bucket: 'hls-defaults', region: 'us-east-1' } },
    },
    {},
  );
  assert.deepEqual(resolved.hls, {
    defaultRenditions: [360, 480, 720, 1080],
    segmentSeconds: 6,
    segmentDelivery: 'redirect',
    urlTtlSeconds: 14_400,
    segmentUrlTtlSeconds: 300,
    bitrates: {
      '360': 800_000,
      '480': 1_400_000,
      '720': 2_800_000,
      '1080': 5_000_000,
      '1440': 9_000_000,
      '2160': 16_000_000,
    },
  });
});

test('folders config defaults to false when unset', () => {
  const resolved = resolveConfig(
    {
      database: { url: 'sqlite://./folders-defaults.sqlite' },
      queue: { redisUrl: 'redis://127.0.0.1:6379' },
      storage: { s3: { bucket: 'folders-defaults', region: 'us-east-1' } },
    },
    {},
  );
  assert.equal(resolved.defaults.folders, false);
});

test('trash config defaults when unset', () => {
  const resolved = resolveConfig(
    {
      database: { url: 'sqlite://./trash-defaults.sqlite' },
      queue: { redisUrl: 'redis://127.0.0.1:6379' },
      storage: { s3: { bucket: 'trash-defaults', region: 'us-east-1' } },
    },
    {},
  );
  assert.equal(resolved.trash.enabled, false);
  assert.equal(resolved.trash.retentionDays, 30);
});

test('placeholders config defaults when unset', () => {
  const resolved = resolveConfig(
    {
      database: { url: 'sqlite://./placeholders-defaults.sqlite' },
      queue: { redisUrl: 'redis://127.0.0.1:6379' },
      storage: { s3: { bucket: 'placeholders-defaults', region: 'us-east-1' } },
    },
    {},
  );
  assert.deepEqual(resolved.placeholders, {
    enabled: true,
    formats: ['thumbhash'],
    dominantColor: true,
    palette: false,
    pdf: 'existing',
    inlineMaxBytes: 5_242_880,
  });
});

test('bulk and archive config defaults when unset', () => {
  const resolved = resolveConfig(
    {
      database: { url: 'sqlite://./bulk-archive-defaults.sqlite' },
      queue: { redisUrl: 'redis://127.0.0.1:6379' },
      storage: { s3: { bucket: 'bulk-archive-defaults', region: 'us-east-1' } },
    },
    {},
  );
  assert.deepEqual(resolved.bulk, {
    maxSyncItems: 100,
    maxItems: 10_000,
    concurrency: 8,
  });
  assert.deepEqual(resolved.archive, {
    maxFiles: 1000,
    maxBytes: 10_737_418_240,
    maxConcurrentPerTenant: 2,
    urlTtlSeconds: 900,
    preparedTtlHours: 24,
  });
});

test('usage cache TTL defaults to 30 when unset', () => {
  const resolved = resolveConfig(
    {
      database: { url: 'sqlite://./usage-defaults.sqlite' },
      queue: { redisUrl: 'redis://127.0.0.1:6379' },
      storage: { s3: { bucket: 'usage-defaults', region: 'us-east-1' } },
    },
    {},
  );
  assert.equal(resolved.usage.cacheTtlSeconds, 30);
});

test('jobs and events retention defaults when unset', () => {
  const resolved = resolveConfig(
    {
      database: { url: 'sqlite://./jobs-events-defaults.sqlite' },
      queue: { redisUrl: 'redis://127.0.0.1:6379' },
      storage: { s3: { bucket: 'jobs-events-defaults', region: 'us-east-1' } },
    },
    {},
  );
  assert.equal(resolved.jobs.historyDays, 30);
  assert.equal(resolved.jobs.failedRetentionDays, 7);
  assert.equal(resolved.events.retentionDays, 7);
  assert.equal(resolved.events.maxWaitSeconds, 30);
});

const MCP_BASE_ENV: Record<string, string> = {
  FILEVORA_ENV: 'test',
  FILEVORA_DATABASE_URL: 'sqlite://./mcp-config-surface.sqlite',
  REDIS_URL: 'redis://127.0.0.1:6379',
  FILEVORA_S3_BUCKET: 'mcp-bucket',
};

function invalidConfigError(run: () => unknown): {
  code?: string;
  message: string;
} {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof Error);
    return error as Error & { code?: string };
  }
  assert.fail('expected INVALID_CONFIG');
}

function invalidConfigCode(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

test('smart crop config defaults and rejects invalid values', () => {
  const resolved = resolveConfig({}, MCP_BASE_ENV);
  assert.deepEqual(resolved.smartCrop, {
    enabled: false,
    ratioSet: '16:9',
    minTrim: 0.25,
    detector: 'smartcrop,attention',
    versions: {
      'media-library': ['HD', 'SD'],
      'web-optimized': ['hd', 'thumbnail'],
    },
    useDescriptions: false,
  });
  for (const minTrim of [0, 0.6]) {
    const ok = resolveConfig({ smartCrop: { minTrim } }, MCP_BASE_ENV);
    assert.equal(ok.smartCrop.minTrim, minTrim);
  }
  const tooHigh = invalidConfigError(() =>
    resolveConfig({ smartCrop: { minTrim: 0.7 } }, MCP_BASE_ENV),
  );
  assert.equal(tooHigh.code, 'INVALID_CONFIG');
  const ratio = invalidConfigError(() =>
    resolveConfig({ smartCrop: { ratioSet: '1:1' as '16:9' } }, MCP_BASE_ENV),
  );
  assert.equal(ratio.code, 'INVALID_CONFIG');
  assert.match(ratio.message, /16:9/);
  assert.match(ratio.message, /4:3/);
  const envRatio = invalidConfigError(() =>
    resolveConfig(
      {},
      { ...MCP_BASE_ENV, FILEVORA_SMART_CROP_RATIO_SET: 'square' },
    ),
  );
  assert.equal(envRatio.code, 'INVALID_CONFIG');
  assert.match(envRatio.message, /16:9/);
  assert.match(envRatio.message, /4:3/);
  const detector = invalidConfigError(() =>
    resolveConfig({ smartCrop: { detector: 'nope' } }, MCP_BASE_ENV),
  );
  assert.equal(detector.code, 'INVALID_CONFIG');
  assert.match(detector.message, /nope/);
  assert.match(detector.message, /smartcrop/);
});

test('mcp config: least-privilege defaults when unset', () => {
  const resolved = resolveConfig({}, MCP_BASE_ENV);
  assert.deepEqual(resolved.mcp, {
    scopes: ['read'],
    maxUrlTtlSeconds: 900,
    allowedOrigins: [],
    rateLimitPerMinute: 120,
    limitsOnRedisError: 'allow',
    maxResults: 50,
    maxConcurrentOperations: 2,
    maxTextBytes: 65_536,
    maxUploadBytes: 104_857_600,
  });
  // tenant, principal, owner and uploadRoot stay unset (the principal id
  // defaults to `mcp` only when the stdio identity is built).
  for (const key of ['tenant', 'principal', 'owner', 'uploadRoot']) {
    assert.equal(key in resolved.mcp, false, key);
  }
  // The identity variables configure the stable identity rule (`mcpServer`,
  // ADR 0038 D20); every other FILEVORA_MCP_* variable is experimental.
  const stableIdentity = new Set([
    'FILEVORA_MCP_TENANT',
    'FILEVORA_MCP_PRINCIPAL',
    'FILEVORA_MCP_OWNER',
  ]);
  for (const key of Object.keys(ENV_OPTION_MAP) as EnvVarKey[]) {
    if (!key.startsWith('FILEVORA_MCP_')) continue;
    const entry: { option: string; experimental?: boolean } =
      ENV_OPTION_MAP[key];
    assert.equal(entry.experimental === true, !stableIdentity.has(key), key);
    assert.ok(entry.option.startsWith('mcp.'), key);
  }
});

test('mcp config: every FILEVORA_MCP_* variable parses', () => {
  const env: Record<string, string> = { ...MCP_BASE_ENV };
  for (const key of Object.keys(SAMPLE_ENV_VALUES) as EnvVarKey[]) {
    if (key.startsWith('FILEVORA_MCP_')) env[key] = SAMPLE_ENV_VALUES[key];
  }
  env.FILEVORA_MCP_SCOPES = ' delivery , read,,read ';
  env.FILEVORA_MCP_ALLOWED_ORIGINS =
    'https://a.example.test, https://b.example.test';
  const resolved = resolveConfig({}, env);
  assert.deepEqual(resolved.mcp, {
    tenant: 'tenant-mcp',
    principal: 'agent-1',
    owner: 'owner-1',
    scopes: ['read', 'delivery'],
    maxUrlTtlSeconds: 600,
    allowedOrigins: ['https://a.example.test', 'https://b.example.test'],
    rateLimitPerMinute: 60,
    limitsOnRedisError: 'deny',
    uploadRoot: '/tmp/filevora-mcp-uploads',
    maxResults: 20,
    maxConcurrentOperations: 4,
    maxTextBytes: 4096,
    maxUploadBytes: 1_048_576,
  });
  // Options override the environment.
  const overridden = resolveConfig(
    { mcp: { tenant: 'from-options', scopes: ['write', 'read'] } },
    env,
  );
  assert.equal(overridden.mcp.tenant, 'from-options');
  assert.deepEqual(overridden.mcp.scopes, ['read', 'write']);
});

test('mcp config: maxUploadBytes never exceeds defaults.maxFileBytes', () => {
  const resolved = resolveConfig(
    {},
    {
      ...MCP_BASE_ENV,
      FILEVORA_MAX_FILE_BYTES: '1000',
      FILEVORA_MCP_MAX_UPLOAD_BYTES: '5000',
    },
  );
  assert.equal(resolved.mcp.maxUploadBytes, 1000);
  const defaulted = resolveConfig(
    {},
    { ...MCP_BASE_ENV, FILEVORA_MAX_FILE_BYTES: '2000' },
  );
  assert.equal(defaulted.mcp.maxUploadBytes, 2000);
});

test('mcp config: invalid values are INVALID_CONFIG and never echo the value', () => {
  const long = 'x'.repeat(257);
  const cases: Array<Record<string, string>> = [
    { FILEVORA_MCP_SCOPES: 'admin' },
    { FILEVORA_MCP_SCOPES: 'read,admin' },
    { FILEVORA_MCP_SCOPES: ',' },
    { FILEVORA_MCP_MAX_URL_TTL_SECONDS: '10' },
    { FILEVORA_MCP_MAX_URL_TTL_SECONDS: '86401' },
    { FILEVORA_MCP_MAX_RESULTS: '500' },
    { FILEVORA_MCP_MAX_RESULTS: '0' },
    { FILEVORA_MCP_MAX_CONCURRENT_OPERATIONS: '21' },
    { FILEVORA_MCP_MAX_TEXT_BYTES: '1048577' },
    { FILEVORA_MCP_RATE_LIMIT_PER_MINUTE: '0' },
    { FILEVORA_MCP_RATE_LIMIT_PER_MINUTE: 'many' },
    { FILEVORA_MCP_LIMITS_ON_REDIS_ERROR: 'maybe' },
    { FILEVORA_MCP_OWNER: long },
    { FILEVORA_MCP_PRINCIPAL: long },
    { FILEVORA_MCP_TENANT: long },
    { FILEVORA_MCP_TENANT: 'tenant\nother' },
  ];
  for (const extra of cases) {
    let caught: unknown;
    try {
      resolveConfig({}, { ...MCP_BASE_ENV, ...extra });
    } catch (error) {
      caught = error;
    }
    const label = Object.keys(extra)[0]!;
    assert.equal(
      (caught as { code?: string } | undefined)?.code,
      'INVALID_CONFIG',
      label,
    );
    const body = JSON.stringify((caught as { toJSON(): unknown }).toJSON());
    const value = Object.values(extra)[0]!;
    // Identity values and scope lists are configuration data: never echoed.
    if (/TENANT|PRINCIPAL|OWNER|SCOPES/.test(label) && value.length > 1)
      assert.ok(!body.includes(value), label);
  }
  const scopes = (() => {
    try {
      resolveConfig({}, { ...MCP_BASE_ENV, FILEVORA_MCP_SCOPES: 'admin' });
    } catch (error) {
      return (error as Error).message;
    }
    return '';
  })();
  assert.equal(scopes, 'FILEVORA_MCP_SCOPES accepts read, write, delivery.');
  assert.equal(
    invalidConfigCode(() =>
      resolveConfig({ mcp: { scopes: ['admin' as 'read'] } }, MCP_BASE_ENV),
    ),
    'INVALID_CONFIG',
  );
  assert.equal(
    invalidConfigCode(() =>
      resolveConfig({ mcp: { unknown: true } as never }, MCP_BASE_ENV),
    ),
    'INVALID_CONFIG',
  );
});

test('mcp config: resolveMcpConfig resolves without the rest of the config', () => {
  const resolved = resolveMcpConfig(
    { mcp: { principal: 'from-flag' } },
    { FILEVORA_MCP_TENANT: 't1', FILEVORA_MCP_PRINCIPAL: 'from-env' },
  );
  assert.equal(resolved.tenant, 't1');
  assert.equal(resolved.principal, 'from-flag');
  assert.deepEqual(resolved.scopes, ['read']);
  assert.equal(
    invalidConfigCode(() =>
      resolveMcpConfig({}, { FILEVORA_MCP_MAX_RESULTS: '500' }),
    ),
    'INVALID_CONFIG',
  );
});

test('mcp config: resolveMcpConfig agrees with resolveConfig', () => {
  const envs: Array<Record<string, string>> = [
    {},
    Object.fromEntries(
      Object.entries(SAMPLE_ENV_VALUES).filter(([key]) =>
        key.startsWith('FILEVORA_MCP_'),
      ),
    ),
    { FILEVORA_MAX_FILE_BYTES: '1000', FILEVORA_MCP_MAX_UPLOAD_BYTES: '5000' },
    { FILEVORA_MCP_SCOPES: 'delivery,write' },
  ];
  for (const extra of envs) {
    const env = { ...MCP_BASE_ENV, ...extra };
    assert.deepEqual(resolveMcpConfig({}, env), resolveConfig({}, env).mcp);
    const overlay = { mcp: { tenant: 'flag', scopes: ['write' as const] } };
    assert.deepEqual(
      resolveMcpConfig(overlay, env),
      resolveConfig(overlay, env).mcp,
    );
  }
  // Both refuse a zero file cap instead of resolving a 0-byte upload cap.
  const zero = { ...MCP_BASE_ENV, FILEVORA_MAX_FILE_BYTES: '0' };
  assert.equal(
    invalidConfigCode(() => resolveConfig({}, zero)),
    'INVALID_CONFIG',
  );
  assert.equal(
    invalidConfigCode(() => resolveMcpConfig({}, zero)),
    'INVALID_CONFIG',
  );
});

test('every manifest env var is in ENV_OPTION_MAP and read by resolveConfig', () => {
  const manifest = readManifest();
  const catalog = manifest.catalog as ManifestCatalog;
  const schemaKeys = (Object.keys(envSchema.shape) as EnvVarKey[]).sort();
  const mapKeys = (Object.keys(ENV_OPTION_MAP) as EnvVarKey[]).sort();
  const manifestKeys = catalog.env.map((entry) => entry.key).sort();

  assert.deepEqual(mapKeys, schemaKeys);
  assert.deepEqual(manifestKeys, schemaKeys);

  for (const key of schemaKeys) {
    assert.ok(
      key === 'REDIS_URL' || key.startsWith('FILEVORA_'),
      `unexpected env var prefix: ${key}`,
    );
    assert.ok(
      SAMPLE_ENV_VALUES[key] !== undefined,
      `missing sample value for ${key}`,
    );
  }

  const baseEnv: Record<string, string> = {
    FILEVORA_ENV: 'test',
    FILEVORA_DATABASE_URL: 'sqlite://./base-config-surface.sqlite',
    REDIS_URL: 'redis://127.0.0.1:6379',
    FILEVORA_S3_BUCKET: 'base-bucket',
    FILEVORA_PROCESSING_MODE: 'sync',
  };

  for (const key of schemaKeys) {
    const entry = ENV_OPTION_MAP[key];
    const env: Record<string, string> = {
      ...baseEnv,
      [key]: SAMPLE_ENV_VALUES[key],
    };
    if (key === 'FILEVORA_RETENTION_ENABLED') {
      env.FILEVORA_RETENTION_MAX_AGE_DAYS = '30';
    }
    if (key === 'FILEVORA_DEFAULT_VISIBILITY') {
      env.FILEVORA_ALLOW_PUBLIC_FILES = 'true';
    }
    if (key === 'FILEVORA_DESCRIBE_FILES') {
      env.FILEVORA_GEMINI_API_KEY = SAMPLE_ENV_VALUES.FILEVORA_GEMINI_API_KEY;
    }
    if (key === 'FILEVORA_DIAGNOSTICS_AI_ENABLED') {
      env.FILEVORA_DIAGNOSTICS_AI_MAX_COST_USD = '0.25';
    }
    const resolved = resolveConfig({}, env);
    if (entry.option === 'signingSecrets') {
      assert.equal(resolved.signingSecrets[0], SAMPLE_ENV_VALUES[key]);
      continue;
    }
    const value = readPath(resolved, entry.option);
    assert.notEqual(
      value,
      undefined,
      `resolveConfig did not populate ${entry.option} from ${key}`,
    );
  }
});

test('every FilesOptions leaf and env var is documented in docs/configuration.md', () => {
  const manifest = readManifest();
  const catalog = manifest.catalog as ManifestCatalog;
  const doc = readFileSync(
    path.join(repoRoot, 'docs', 'configuration.md'),
    'utf8',
  );
  for (const envEntry of catalog.env) {
    assert.ok(
      doc.includes(`\`${envEntry.key}\``),
      `docs/configuration.md does not document env var ${envEntry.key}`,
    );
  }
  for (const optEntry of catalog.config) {
    assert.ok(
      doc.includes(`\`${optEntry.key}\``),
      `docs/configuration.md does not document option ${optEntry.key}`,
    );
  }
});

test('zero legacy FILES_* env var names remain outside CHANGELOG.md, docs/migrating-to-1.0.md, adr/, and prompts/', () => {
  const skippedDirs = new Set([
    '.git',
    'node_modules',
    'dist',
    'graphify-out',
    '.turbo',
    'coverage',
  ]);
  const pattern = new RegExp(`\\b${LEGACY_PREFIX}[A-Z0-9_]+`, 'g');
  const hits: string[] = [];

  function walk(dir: string): void {
    for (const entry of readdirSync(dir)) {
      if (skippedDirs.has(entry)) continue;
      const full = path.join(dir, entry);
      const rel = path.relative(repoRoot, full);
      const stats = statSync(full);
      if (stats.isDirectory()) {
        // adr/ and prompts/ are historical records (decisions and the
        // original feature prompts) and keep the names they were written with.
        if (rel === 'adr' || rel === 'prompts') continue;
        walk(full);
        continue;
      }
      if (rel === 'CHANGELOG.md' || rel === 'docs/migrating-to-1.0.md')
        continue;
      if (
        /\.(png|jpg|jpeg|webp|gif|pdf|mp4|mp3|m4a|wav|sqlite|zip|gz|tgz|woff2?)$/i.test(
          entry,
        )
      ) {
        continue;
      }
      const text = readFileSync(full, 'utf8');
      const matches = text.match(pattern);
      if (matches) {
        hits.push(`${rel}: ${[...new Set(matches)].join(', ')}`);
      }
    }
  }

  walk(repoRoot);
  assert.deepEqual(hits, []);
});

test('doctor warns on legacy FILES_* and unknown FILEVORA_* env vars with suggestions', async () => {
  const legacyKey = `${LEGACY_PREFIX}S3_BUCKET`;
  const legacyTtlKey = `${LEGACY_PREFIX}UPLOAD_SESSION_TTL_SECONDS`;
  const report = await runDoctor(
    {
      env: 'test',
      database: {
        url: `sqlite://${path.join(tmpdir(), 'filevora-doctor-env.sqlite')}`,
      },
      queue: { redisUrl: 'redis://127.0.0.1:1' },
      storage: { s3: { bucket: 'test-bucket' } },
    },
    {
      [legacyKey]: 'old-bucket',
      [legacyTtlKey]: '3600',
      FILEVORA_S3_BUKCET: 'typo-bucket',
      FILEVORA_UPLOAD_SESSION_TTL_SECONDS: '3600',
      FILEVORA_DESCRIBE_ASSETS: 'true',
    },
  );
  const envCheck = report.checks.find((check) => check.id === 'env');
  assert.ok(envCheck, 'expected doctor env check');
  assert.equal(envCheck.status, 'warn');
  assert.equal(envCheck.code, 'DOCTOR_UNKNOWN_ENV');
  const combined = `${envCheck.message} ${envCheck.fix ?? ''}`;
  assert.match(combined, /FILEVORA_S3_BUCKET/);
  assert.match(combined, /FILEVORA_S3_BUKCET/);
  assert.match(combined, /FILEVORA_UPLOAD_TTL_SECONDS/);
  assert.match(combined, /FILEVORA_DESCRIBE_FILES/);
});
