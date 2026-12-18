import os from 'node:os';
import { DESCRIPTION_KEY_MESSAGE } from '../descriptions/messages.js';
import { DEFAULT_GEMINI_MODEL } from '../descriptions/gemini.js';
import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_SEMANTIC_SEARCH_MAX_RESULTS,
  DEFAULT_SEMANTIC_SEARCH_MIN_SCORE,
} from '../search/defaults.js';
import {
  DEFAULT_HLS_BITRATES,
  DEFAULT_HLS_RENDITIONS,
  DEFAULT_HLS_SEGMENT_SECONDS,
  DEFAULT_HLS_SEGMENT_URL_TTL_SECONDS,
  DEFAULT_HLS_URL_TTL_SECONDS,
} from '../hls/defaults.js';
import { fail } from '../errors/error.js';
import { assertConfiguredPreset } from '../presets/expand.js';
import { customPresetMap } from '../presets/catalog.js';
import type { CustomPresetMap } from '../presets/schema.js';
import { createClamAvScanner } from '../safety/scan.js';
import { redactValue } from '../redact.js';
import type { ResolvedTelemetry } from '../telemetry/types.js';
import { detectRuntime } from './runtime.js';
import {
  resolveSmartCrop,
  type SmartCropSettings,
} from '../smart-crop/config.js';
import type { FocusDetector } from '../smart-crop/types.js';
import {
  DEFAULT_MIME_TYPES,
  envSchema,
  filesOptionsSchema,
  type FilesOptions,
} from './schema.js';
import {
  invalidConfig,
  isRecord,
  mcpOptionsFromEnv,
  normalizeMcpScopes,
  normalizePlaceholderFormats,
  optionsFromEnv,
  type McpConfigScope,
} from './from-env.js';

export type { McpConfigScope };
export { normalizeMcpScopes, normalizePlaceholderFormats };

type SmartCropOptionInput = NonNullable<FilesOptions['smartCrop']>;

/**
 * `createFiles` options. `smartCrop.detector` may be the chain string or a
 * host `FocusDetector`. The function is not in the JSON schema. Zod still
 * sees a string: the function is removed before parse and kept beside it.
 */
export type CreateFilesOptions = Omit<FilesOptions, 'smartCrop'> & {
  smartCrop?: Omit<SmartCropOptionInput, 'detector'> & {
    detector?: string | FocusDetector;
  };
};

function splitSmartCropDetector(options: CreateFilesOptions): {
  options: FilesOptions;
  hostDetector?: FocusDetector;
} {
  const detector = options.smartCrop?.detector;
  if (typeof detector !== 'function')
    return { options: options as FilesOptions };
  const smartCrop = { ...(options.smartCrop ?? {}) };
  delete smartCrop.detector;
  return {
    hostDetector: detector,
    options: { ...options, smartCrop } as FilesOptions,
  };
}

/**
 * @experimental Resolved MCP server settings (ADR 0038). `tenant`, `principal`,
 * `owner`, and `uploadRoot` stay unset when not configured, so `redactConfig`
 * shows what was configured; the principal id defaults to `mcp` when the
 * stdio identity is built.
 */
export interface ResolvedMcp {
  tenant?: string;
  principal?: string;
  owner?: string;
  /** Deduplicated, in the order read, write, delivery. */
  scopes: McpConfigScope[];
  maxUrlTtlSeconds: number;
  /** Empty: same-origin requests only. */
  allowedOrigins: string[];
  rateLimitPerMinute: number;
  limitsOnRedisError: 'allow' | 'deny';
  uploadRoot?: string;
  maxResults: number;
  maxConcurrentOperations: number;
  maxTextBytes: number;
  /** Never above `defaults.maxFileBytes`. */
  maxUploadBytes: number;
}

export interface ResolvedConfig {
  env: 'development' | 'test' | 'production';
  runtime: 'long-running' | 'serverless' | 'edge';
  singleHostAcknowledged: boolean;
  strict: boolean;
  publicBaseUrl?: string;
  signingSecret?: string;
  /** First entry signs new URLs. Every entry verifies, so a previous key can stay during rotation. */
  signingSecrets: string[];
  database: {
    driver: 'sqlite' | 'postgres' | 'mysql';
    url: string;
    filename: string;
    schema: string;
    autoMigrate: boolean;
  };
  queue: {
    redisUrl: string;
    maxAttempts: number;
    leaseSeconds: number;
    timeoutSeconds: number;
    backoffBaseMs: number;
  };
  storage: {
    s3: {
      endpoint?: string;
      region: string;
      bucket: string;
      accessKeyId?: string;
      secretAccessKey?: string;
      sessionToken?: string;
      forcePathStyle: boolean;
      multipartThresholdBytes: number;
      partSizeBytes: number;
      signedUrlTtlSeconds: number;
      uploadGrantTtlSeconds: number;
    };
  };
  processing: {
    mode: 'worker' | 'distributed' | 'sync';
    spawn: 'on-demand' | 'never';
    concurrency: number;
    tempDir: string;
    tempMaxBytes: number;
    shutdownGraceMs: number;
    ffmpegPath: string;
    ffprobePath: string;
    videoMaxDurationSeconds: number;
    videoMaxOutputHeight: number;
    imageMaxPixels: number;
  };
  upload: {
    chunkBytes: number;
    partConcurrency: number;
    fileConcurrency: number;
    retryMaxAttempts: number;
    ttlSeconds: number;
  };
  delivery: {
    urlTtlSeconds: number;
    accessLoggingEnabled: boolean;
    cacheEnabled: boolean;
    cacheTtlSeconds: number;
  };
  retention: {
    enabled: boolean;
    maxAgeDays: number | null;
    unusedAfterDays: number | null;
    inactivityEvidence: 'application-touch' | 'url-issued' | 'proxy-access';
    gracePeriodDays: number;
    keepOriginal: boolean;
    cleanupIntervalMinutes: number;
  };
  trash: {
    enabled: boolean;
    retentionDays: number;
  };
  dedup: {
    mode: 'off' | 'share' | 'return-existing';
    scope: 'owner' | 'tenant';
    instantUpload: boolean;
    discloseToUploader: boolean;
    reuseDescriptions: boolean;
  };
  bulk: {
    maxSyncItems: number;
    maxItems: number;
    concurrency: number;
  };
  archive: {
    maxFiles: number;
    maxBytes: number;
    maxConcurrentPerTenant: number;
    urlTtlSeconds: number;
    preparedTtlHours: number;
  };
  placeholders: {
    enabled: boolean;
    formats: Array<'thumbhash' | 'blurhash'>;
    dominantColor: boolean;
    palette: boolean;
    pdf: 'off' | 'existing' | 'render';
    inlineMaxBytes: number;
  };
  smartCrop: SmartCropSettings;
  usage: {
    /** Redis TTL for usage reports. `0` disables. Enforcement never reads this cache. */
    cacheTtlSeconds: number;
  };
  jobs: {
    /** Days to keep finished job rows in the host database. */
    historyDays: number;
    /** Days before failed BullMQ jobs are removed (DB keeps history). */
    failedRetentionDays: number;
  };
  events: {
    /** Days to keep event-log rows. */
    retentionDays: number;
    /** Upper bound for long-polling GET /events. */
    maxWaitSeconds: number;
  };
  descriptions: {
    enabled: boolean;
    apiKey: string;
    model: string;
    videoHeight: number;
    retryDelayMs: number;
    fetchImpl?: typeof fetch;
  };
  search: {
    embeddingModel: string;
    embeddingDimensions: number;
    minScore: number;
    maxResults: number;
  };
  /** @experimental HLS output (ADR 0030). */
  hls: {
    /** Short-side targets, ascending. */
    defaultRenditions: number[];
    segmentSeconds: number;
    segmentDelivery: 'redirect' | 'proxy';
    urlTtlSeconds: number;
    segmentUrlTtlSeconds: number;
    /** Built-in table merged with configured overrides, keyed by short side. */
    bitrates: Record<string, number>;
  };
  /** @experimental OpenTelemetry settings (ADR 0037). */
  telemetry: ResolvedTelemetry;
  /** @experimental MCP server settings (ADR 0038). */
  mcp: ResolvedMcp;
  diagnostics: {
    format: 'structured';
    aiEnabled: boolean;
    aiProvider?: 'openai' | 'anthropic' | 'gemini' | 'custom';
    aiModel?: string;
    aiMaxCostUsd: number;
    aiRedact: boolean;
  };
  safety: {
    exif: 'gps' | 'all' | 'none';
    typeMaxBytes: Record<string, number>;
    malwareScan: 'off' | 'clamav';
    clamavHost: string;
    clamavPort: number;
    scanner?: import('../safety/scan.js').MalwareScanner;
  };
  remote: {
    maxBytes: number;
    connectTimeoutMs: number;
    timeoutMs: number;
    maxRedirects: number;
    allowedPorts: number[];
    allowPrivate: boolean;
    allowHosts: string[];
    denyHosts: string[];
  };
  webhooks: {
    allowLoopback: boolean;
    url?: string;
    secret?: string;
  };
  defaults: {
    visibility: 'private' | 'public';
    preserveOriginal: boolean;
    preset: string;
    thumbnailWidth: 320 | 480;
    maxFileBytes: number;
    allowedMimeTypes: string[];
    maxFilesPerBatch: number;
    tenantQuotaBytes?: number;
    allowPublicFiles: boolean;
    folders: boolean;
  };
  presets: CustomPresetMap;
}

function mergeDefined(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (Array.isArray(override)) return override;
  if (isRecord(base) && isRecord(override)) {
    const output: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(override)) {
      output[key] = mergeDefined(base[key], value);
    }
    return output;
  }
  return override;
}

const DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024;

type McpInput = NonNullable<ReturnType<typeof filesOptionsSchema.parse>['mcp']>;

/** Defaults for the MCP settings (ADR 0038): least privilege. */
function resolveMcp(
  input: McpInput | undefined,
  maxFileBytes: number,
): ResolvedMcp {
  return {
    ...(input?.tenant !== undefined ? { tenant: input.tenant } : {}),
    ...(input?.principal !== undefined ? { principal: input.principal } : {}),
    ...(input?.owner !== undefined ? { owner: input.owner } : {}),
    scopes: normalizeMcpScopes(input?.scopes ?? ['read']),
    maxUrlTtlSeconds: input?.maxUrlTtlSeconds ?? 900,
    allowedOrigins: [...(input?.allowedOrigins ?? [])],
    rateLimitPerMinute: input?.rateLimitPerMinute ?? 120,
    limitsOnRedisError: input?.limitsOnRedisError ?? 'allow',
    ...(input?.uploadRoot !== undefined
      ? { uploadRoot: input.uploadRoot }
      : {}),
    maxResults: input?.maxResults ?? 50,
    maxConcurrentOperations: input?.maxConcurrentOperations ?? 2,
    maxTextBytes: input?.maxTextBytes ?? 65_536,
    maxUploadBytes: Math.min(
      input?.maxUploadBytes ?? DEFAULT_MAX_FILE_BYTES,
      maxFileBytes,
    ),
  };
}

/**
 * @experimental Resolves only the MCP settings (`mcp` option plus the
 * `FILEVORA_MCP_*` variables and `FILEVORA_MAX_FILE_BYTES`), without the rest
 * of the configuration. `filevora mcp` uses it so its identity, scopes, and
 * limits apply even when the full configuration does not resolve (diagnostic
 * tools still run then). Throws `INVALID_CONFIG` on an invalid MCP setting.
 */
export function resolveMcpConfig(
  options: CreateFilesOptions = {},
  env: NodeJS.ProcessEnv = {},
): ResolvedMcp {
  const subset: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (
      typeof value === 'string' &&
      (key.startsWith('FILEVORA_MCP_') || key === 'FILEVORA_MAX_FILE_BYTES')
    ) {
      subset[key] = value;
    }
  }
  const parsedEnv = envSchema.safeParse(subset);
  if (!parsedEnv.success) throw invalidConfig(parsedEnv.error);
  const fromEnv = mcpOptionsFromEnv(parsedEnv.data).mcp;
  const merged = mergeDefined(fromEnv, options.mcp);
  const mcpSchema = filesOptionsSchema.shape.mcp;
  const parsed = mcpSchema.safeParse(merged);
  if (!parsed.success) {
    throw invalidConfig(parsed.error, ['mcp']);
  }
  const maxFileBytes =
    options.defaults?.maxFileBytes ??
    parsedEnv.data.FILEVORA_MAX_FILE_BYTES ??
    DEFAULT_MAX_FILE_BYTES;
  // Same rule as resolveConfig (`defaults.maxFileBytes` is a positive
  // integer), so the upload cap never resolves to 0 here while the full
  // configuration would refuse it.
  const defaults = filesOptionsSchema.shape.defaults.safeParse({
    maxFileBytes,
  });
  if (!defaults.success) throw invalidConfig(defaults.error, ['defaults']);
  return resolveMcp(parsed.data, maxFileBytes);
}

/**
 * Resolve configuration. Explicit options override environment variables,
 * which override documented defaults. Does not read `.env` files and does not
 * open storage or spawn a worker.
 */
export function supportedDatabases(): string {
  return 'Filevora supports PostgreSQL (postgres:// or postgresql://), MySQL/MariaDB (mysql:// or mariadb://), and SQLite (sqlite:// or a file path).';
}

function hostDatabase(raw: string): {
  driver: 'sqlite' | 'postgres' | 'mysql';
  url: string;
  filename: string;
} {
  const value = raw.trim();
  const lower = value.toLowerCase();
  if (lower.startsWith('postgres://') || lower.startsWith('postgresql://')) {
    return { driver: 'postgres', url: value, filename: '' };
  }
  if (lower.startsWith('mysql://') || lower.startsWith('mariadb://')) {
    return { driver: 'mysql', url: value, filename: '' };
  }
  // `sqlite:` and `file:` take the path after `//` or, without slashes, right
  // after the colon (`sqlite:/abs/db.sqlite`). Without this, a single-slash
  // `sqlite:/abs` fell through to the plain-path branch and SQLite created a
  // relative `sqlite:/abs/...` directory tree in the working directory.
  if (lower.startsWith('sqlite:') || lower.startsWith('file:')) {
    const filename = value.replace(/^(sqlite|file):(\/\/)?/i, '');
    return { driver: 'sqlite', url: value, filename };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    throw fail('INVALID_CONFIG', {
      message: `Unsupported database URL. ${supportedDatabases()}`,
    });
  }
  return { driver: 'sqlite', url: value, filename: value };
}

export function resolveConfig(
  options: CreateFilesOptions = {},
  env: NodeJS.ProcessEnv = {},
): ResolvedConfig {
  const split = splitSmartCropDetector(options);
  const merged = mergeDefined(optionsFromEnv(env), split.options);
  const parsed = filesOptionsSchema.safeParse(merged);
  if (!parsed.success) throw invalidConfig(parsed.error);
  const input = parsed.data;
  const runtime = input.runtime ?? detectRuntime(env);
  const nodeEnv =
    env.NODE_ENV === 'production'
      ? 'production'
      : env.NODE_ENV === 'test'
        ? 'test'
        : 'development';
  const sdkEnv = input.env ?? nodeEnv;

  if (input.processing?.mode === 'sync' && sdkEnv !== 'test') {
    throw fail('INVALID_CONFIG', {
      message:
        'processing.mode "sync" runs jobs in the caller and is only available when env is test. Use filevora/testing.',
    });
  }

  const databaseUrl = input.database?.url;
  if (!databaseUrl) {
    throw fail('INVALID_CONFIG', {
      message: `FILEVORA_DATABASE_URL is required. ${supportedDatabases()}`,
    });
  }
  const hostDb = hostDatabase(databaseUrl);
  const databaseDriver = hostDb.driver;
  const mode = input.processing?.mode ?? 'worker';
  const spawn =
    input.processing?.spawn ?? (mode === 'worker' ? 'on-demand' : 'never');
  const singleHostAcknowledged = input.singleHostAcknowledged ?? false;
  const allowPublic = input.defaults?.allowPublicFiles ?? false;
  const folders = input.defaults?.folders ?? false;
  const visibility = input.defaults?.visibility ?? 'private';

  if (visibility === 'public' && !allowPublic) {
    throw fail('INVALID_CONFIG', {
      message:
        'Public visibility requires defaults.allowPublicFiles or FILEVORA_ALLOW_PUBLIC_FILES=true.',
    });
  }
  if (!input.storage?.s3?.bucket) {
    throw fail('INVALID_CONFIG', {
      message: 'S3 storage requires storage.s3.bucket or FILEVORA_S3_BUCKET.',
    });
  }
  if (
    input.retention?.enabled === true &&
    (input.retention.maxAgeDays === undefined ||
      input.retention.maxAgeDays === null) &&
    (input.retention.unusedAfterDays === undefined ||
      input.retention.unusedAfterDays === null)
  ) {
    throw fail('RETENTION_POLICY_UNSAFE', {
      message:
        'Retention is enabled but neither max age nor an inactivity TTL is set.',
    });
  }

  if (
    sdkEnv === 'production' &&
    databaseDriver === 'sqlite' &&
    !singleHostAcknowledged
  ) {
    throw fail('UNSAFE_PRODUCTION_CONFIG', {
      message: 'Production SQLite metadata requires singleHostAcknowledged.',
      context: { databaseDriver },
    });
  }
  if (
    (runtime === 'serverless' || runtime === 'edge') &&
    mode === 'worker' &&
    spawn === 'on-demand'
  ) {
    throw fail('WORKER_UNSUPPORTED_RUNTIME', {
      context: { runtime, mode, spawn },
    });
  }
  if (mode === 'distributed' && spawn === 'on-demand') {
    throw fail('INVALID_CONFIG', {
      message:
        'Distributed processing cannot auto-spawn a worker. Deploy `filevora worker` separately.',
    });
  }
  if (mode === 'distributed' && databaseDriver === 'sqlite') {
    throw fail('INVALID_CONFIG', {
      message:
        'Distributed processing requires PostgreSQL or MySQL/MariaDB metadata, not SQLite.',
    });
  }

  const presets = customPresetMap(input.presets);
  const presetName = input.defaults?.preset ?? 'web-optimized';
  assertConfiguredPreset(presetName, presets);

  const chunkBytes =
    input.upload?.chunkBytes ??
    input.storage?.s3?.partSizeBytes ??
    8 * 1024 * 1024;
  if (chunkBytes < 5 * 1024 * 1024 && sdkEnv === 'production') {
    throw fail('INVALID_CONFIG', {
      message:
        'S3 part size must be at least 5 MiB in production, except the final part.',
    });
  }

  const signingSecrets = parseSigningSecrets(
    input.signingSecrets,
    input.signingSecret,
  );
  const malwareScan = input.safety?.malwareScan ?? 'off';
  const clamavHost = input.safety?.clamavHost ?? '127.0.0.1';
  const clamavPort = input.safety?.clamavPort ?? 3310;

  const resolved: ResolvedConfig = {
    env: sdkEnv,
    runtime,
    singleHostAcknowledged,
    strict: input.strict ?? true,
    ...(input.publicBaseUrl ? { publicBaseUrl: input.publicBaseUrl } : {}),
    ...(signingSecrets[0] ? { signingSecret: signingSecrets[0] } : {}),
    signingSecrets,
    database: {
      driver: databaseDriver,
      url: hostDb.url,
      filename: hostDb.filename,
      schema: input.database?.schema ?? 'filevora',
      autoMigrate: input.database?.autoMigrate !== false,
    },
    queue: {
      redisUrl: input.queue?.redisUrl ?? '',
      maxAttempts: input.queue?.maxAttempts ?? 5,
      leaseSeconds: input.queue?.leaseSeconds ?? 120,
      timeoutSeconds: input.queue?.timeoutSeconds ?? 3600,
      backoffBaseMs: input.queue?.backoffBaseMs ?? 1000,
    },
    storage: {
      s3: {
        ...(input.storage?.s3?.endpoint
          ? { endpoint: input.storage.s3.endpoint }
          : {}),
        region: input.storage?.s3?.region ?? 'us-east-1',
        bucket: input.storage?.s3?.bucket ?? '',
        ...(input.storage?.s3?.accessKeyId
          ? { accessKeyId: input.storage.s3.accessKeyId }
          : {}),
        ...(input.storage?.s3?.secretAccessKey
          ? { secretAccessKey: input.storage.s3.secretAccessKey }
          : {}),
        ...(input.storage?.s3?.sessionToken
          ? { sessionToken: input.storage.s3.sessionToken }
          : {}),
        forcePathStyle:
          input.storage?.s3?.forcePathStyle ??
          Boolean(input.storage?.s3?.endpoint),
        multipartThresholdBytes:
          input.storage?.s3?.multipartThresholdBytes ?? 16 * 1024 * 1024,
        partSizeBytes: input.storage?.s3?.partSizeBytes ?? chunkBytes,
        signedUrlTtlSeconds: input.storage?.s3?.signedUrlTtlSeconds ?? 900,
        uploadGrantTtlSeconds: input.storage?.s3?.uploadGrantTtlSeconds ?? 900,
      },
    },
    processing: {
      mode,
      spawn,
      concurrency: input.processing?.concurrency ?? 2,
      tempDir: input.processing?.tempDir ?? os.tmpdir(),
      tempMaxBytes: input.processing?.tempMaxBytes ?? 2 * 1024 * 1024 * 1024,
      shutdownGraceMs: input.processing?.shutdownGraceMs ?? 15_000,
      ffmpegPath: input.processing?.ffmpegPath ?? 'ffmpeg',
      ffprobePath: input.processing?.ffprobePath ?? 'ffprobe',
      videoMaxDurationSeconds: input.processing?.videoMaxDurationSeconds ?? 600,
      videoMaxOutputHeight: input.processing?.videoMaxOutputHeight ?? 1080,
      imageMaxPixels: input.processing?.imageMaxPixels ?? 40_000_000,
    },
    upload: {
      chunkBytes,
      partConcurrency: input.upload?.partConcurrency ?? 4,
      fileConcurrency: input.upload?.fileConcurrency ?? 3,
      retryMaxAttempts: input.upload?.retryMaxAttempts ?? 5,
      ttlSeconds: input.upload?.ttlSeconds ?? 86_400,
    },
    delivery: {
      urlTtlSeconds:
        input.delivery?.urlTtlSeconds ??
        input.storage?.s3?.signedUrlTtlSeconds ??
        900,
      accessLoggingEnabled: input.delivery?.accessLoggingEnabled ?? false,
      cacheEnabled: input.delivery?.cacheEnabled ?? true,
      cacheTtlSeconds: input.delivery?.cacheTtlSeconds ?? 300,
    },
    retention: {
      enabled: input.retention?.enabled ?? false,
      maxAgeDays: input.retention?.maxAgeDays ?? null,
      unusedAfterDays: input.retention?.unusedAfterDays ?? null,
      inactivityEvidence:
        input.retention?.inactivityEvidence ?? 'application-touch',
      gracePeriodDays: input.retention?.gracePeriodDays ?? 7,
      keepOriginal: input.retention?.keepOriginal ?? true,
      cleanupIntervalMinutes: input.retention?.cleanupIntervalMinutes ?? 60,
    },
    trash: {
      enabled: input.trash?.enabled ?? false,
      retentionDays: input.trash?.retentionDays ?? 30,
    },
    dedup: {
      mode: input.dedup?.mode ?? 'off',
      scope: input.dedup?.scope ?? 'owner',
      instantUpload: input.dedup?.instantUpload ?? false,
      discloseToUploader: input.dedup?.discloseToUploader ?? false,
      reuseDescriptions: input.dedup?.reuseDescriptions ?? true,
    },
    bulk: {
      maxSyncItems: input.bulk?.maxSyncItems ?? 100,
      maxItems: input.bulk?.maxItems ?? 10_000,
      concurrency: input.bulk?.concurrency ?? 8,
    },
    archive: {
      maxFiles: input.archive?.maxFiles ?? 1000,
      maxBytes: input.archive?.maxBytes ?? 10_737_418_240,
      maxConcurrentPerTenant: input.archive?.maxConcurrentPerTenant ?? 2,
      urlTtlSeconds: input.archive?.urlTtlSeconds ?? 900,
      preparedTtlHours: input.archive?.preparedTtlHours ?? 24,
    },
    placeholders: {
      enabled: input.placeholders?.enabled ?? true,
      formats:
        input.placeholders?.formats !== undefined
          ? normalizePlaceholderFormats(input.placeholders.formats)
          : ['thumbhash'],
      dominantColor: input.placeholders?.dominantColor ?? true,
      palette: input.placeholders?.palette ?? false,
      pdf: input.placeholders?.pdf ?? 'existing',
      inlineMaxBytes: input.placeholders?.inlineMaxBytes ?? 5_242_880,
    },
    smartCrop: split.hostDetector
      ? {
          ...resolveSmartCrop(input.smartCrop),
          hostDetector: split.hostDetector,
        }
      : resolveSmartCrop(input.smartCrop),
    usage: {
      cacheTtlSeconds: input.usage?.cacheTtlSeconds ?? 30,
    },
    jobs: {
      historyDays: input.jobs?.historyDays ?? 30,
      failedRetentionDays: input.jobs?.failedRetentionDays ?? 7,
    },
    events: {
      retentionDays: input.events?.retentionDays ?? 7,
      maxWaitSeconds: input.events?.maxWaitSeconds ?? 30,
    },
    descriptions: {
      enabled: input.descriptions?.enabled ?? false,
      apiKey: input.descriptions?.apiKey ?? '',
      model: input.descriptions?.model || DEFAULT_GEMINI_MODEL,
      videoHeight: input.descriptions?.videoHeight ?? 720,
      retryDelayMs: input.descriptions?.retryDelayMs ?? 200,
      ...(input.descriptions?.fetchImpl
        ? { fetchImpl: input.descriptions.fetchImpl }
        : {}),
    },
    search: {
      embeddingModel: input.search?.embeddingModel || DEFAULT_EMBEDDING_MODEL,
      embeddingDimensions:
        input.search?.embeddingDimensions ?? DEFAULT_EMBEDDING_DIMENSIONS,
      minScore: input.search?.minScore ?? DEFAULT_SEMANTIC_SEARCH_MIN_SCORE,
      maxResults:
        input.search?.maxResults ?? DEFAULT_SEMANTIC_SEARCH_MAX_RESULTS,
    },
    hls: {
      defaultRenditions: [
        ...(input.hls?.defaultRenditions ?? DEFAULT_HLS_RENDITIONS),
      ].sort((a, b) => a - b),
      segmentSeconds: input.hls?.segmentSeconds ?? DEFAULT_HLS_SEGMENT_SECONDS,
      segmentDelivery: input.hls?.segmentDelivery ?? 'redirect',
      urlTtlSeconds: input.hls?.urlTtlSeconds ?? DEFAULT_HLS_URL_TTL_SECONDS,
      segmentUrlTtlSeconds:
        input.hls?.segmentUrlTtlSeconds ?? DEFAULT_HLS_SEGMENT_URL_TTL_SECONDS,
      bitrates: { ...DEFAULT_HLS_BITRATES, ...(input.hls?.bitrates ?? {}) },
    },
    mcp: resolveMcp(
      input.mcp,
      input.defaults?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    ),
    telemetry: {
      enabled: input.telemetry?.enabled ?? true,
      recordIds: input.telemetry?.recordIds ?? true,
      recordTenant: input.telemetry?.recordTenant ?? false,
      metricTenantAttribute: input.telemetry?.metricTenantAttribute ?? false,
      segmentSpans: input.telemetry?.segmentSpans ?? false,
      propagateWebhooks: input.telemetry?.propagateWebhooks ?? false,
      ...(input.telemetry?.setupModule
        ? { setupModule: input.telemetry.setupModule }
        : {}),
      ...(input.telemetry?.tracerProvider
        ? { tracerProvider: input.telemetry.tracerProvider }
        : {}),
      ...(input.telemetry?.meterProvider
        ? { meterProvider: input.telemetry.meterProvider }
        : {}),
    },
    diagnostics: {
      format: 'structured',
      aiEnabled: input.diagnostics?.aiEnabled ?? false,
      ...(input.diagnostics?.aiProvider
        ? { aiProvider: input.diagnostics.aiProvider }
        : {}),
      ...(input.diagnostics?.aiModel
        ? { aiModel: input.diagnostics.aiModel }
        : {}),
      aiMaxCostUsd: input.diagnostics?.aiMaxCostUsd ?? 0,
      aiRedact: input.diagnostics?.aiRedact ?? true,
    },
    safety: {
      exif: input.safety?.exif ?? 'gps',
      typeMaxBytes: input.safety?.typeMaxBytes ?? {},
      malwareScan,
      clamavHost,
      clamavPort,
      ...(input.safety?.scanner
        ? { scanner: input.safety.scanner }
        : malwareScan === 'clamav'
          ? {
              scanner: createClamAvScanner({
                host: clamavHost,
                port: clamavPort,
              }),
            }
          : {}),
    },
    remote: {
      maxBytes: Math.min(
        input.remote?.maxBytes ??
          input.defaults?.maxFileBytes ??
          100 * 1024 * 1024,
        input.defaults?.maxFileBytes ?? 100 * 1024 * 1024,
      ),
      connectTimeoutMs: input.remote?.connectTimeoutMs ?? 10_000,
      timeoutMs: input.remote?.timeoutMs ?? 120_000,
      maxRedirects: input.remote?.maxRedirects ?? 3,
      allowedPorts: input.remote?.allowedPorts ?? [80, 443],
      allowPrivate: input.remote?.allowPrivate ?? false,
      allowHosts: input.remote?.allowHosts ?? [],
      denyHosts: input.remote?.denyHosts ?? [],
    },
    webhooks: {
      allowLoopback: input.webhooks?.allowLoopback ?? sdkEnv !== 'production',
      ...(input.webhooks?.url ? { url: input.webhooks.url } : {}),
      ...(input.webhooks?.secret ? { secret: input.webhooks.secret } : {}),
    },
    defaults: {
      visibility,
      preserveOriginal: input.defaults?.preserveOriginal ?? true,
      preset: presetName,
      thumbnailWidth: input.defaults?.thumbnailWidth ?? 480,
      maxFileBytes: input.defaults?.maxFileBytes ?? 100 * 1024 * 1024,
      allowedMimeTypes: input.defaults?.allowedMimeTypes ?? [
        ...DEFAULT_MIME_TYPES,
      ],
      maxFilesPerBatch: input.defaults?.maxFilesPerBatch ?? 10,
      ...(input.defaults?.tenantQuotaBytes
        ? { tenantQuotaBytes: input.defaults.tenantQuotaBytes }
        : {}),
      allowPublicFiles: allowPublic,
      folders,
    },
    presets,
  };

  if (!resolved.queue.redisUrl) {
    throw fail('INVALID_CONFIG', {
      message:
        'REDIS_URL is required. Filevora runs processing jobs on BullMQ in a separate worker.',
    });
  }
  if (resolved.hls.segmentUrlTtlSeconds > resolved.hls.urlTtlSeconds) {
    throw fail('INVALID_CONFIG', {
      message:
        'hls.segmentUrlTtlSeconds (FILEVORA_HLS_SEGMENT_URL_TTL_SECONDS) must not exceed hls.urlTtlSeconds (FILEVORA_HLS_URL_TTL_SECONDS).',
    });
  }
  if (resolved.descriptions.enabled && !resolved.descriptions.apiKey) {
    throw fail('DESCRIPTION_NOT_CONFIGURED', {
      message: DESCRIPTION_KEY_MESSAGE,
    });
  }
  if (
    resolved.diagnostics.aiEnabled &&
    resolved.diagnostics.aiMaxCostUsd <= 0
  ) {
    throw fail('INVALID_CONFIG', {
      message:
        'AI diagnostics require diagnostics.aiMaxCostUsd above zero when enabled.',
    });
  }
  return resolved;
}

function parseSigningSecrets(
  list: string[] | undefined,
  single: string | undefined,
): string[] {
  const chosen = list?.length ? list : single ? [single] : [];
  for (const secret of chosen) {
    if (secret.length < 16) {
      throw fail('INVALID_CONFIG', {
        message:
          'Each FILEVORA_SIGNING_SECRET entry must be at least 16 characters.',
      });
    }
  }
  return chosen;
}

/** Config view safe to print. Secrets and connection passwords are removed. */
export function redactConfig(config: ResolvedConfig): unknown {
  const telemetry = config.telemetry as ResolvedTelemetry | undefined;
  if (!telemetry?.tracerProvider && !telemetry?.meterProvider) {
    return redactValue(config);
  }
  return redactValue({
    ...config,
    telemetry: {
      ...telemetry,
      ...(telemetry.tracerProvider ? { tracerProvider: '[provider]' } : {}),
      ...(telemetry.meterProvider ? { meterProvider: '[provider]' } : {}),
    },
  });
}
