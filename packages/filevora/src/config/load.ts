import os from 'node:os';
import type { ZodError } from 'zod';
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
import { type CustomPresetMap, parsePresetJson } from '../presets/schema.js';
import { parseTypeLimits } from '../safety/limits.js';
import { createClamAvScanner } from '../safety/scan.js';
import { redactValue } from '../redact.js';
import type { ResolvedTelemetry } from '../telemetry/types.js';
import { detectRuntime } from './runtime.js';
import {
  parseSmartCropVersions,
  resolveSmartCrop,
  type SmartCropSettings,
} from '../smart-crop/config.js';
import type { FocusDetector } from '../smart-crop/types.js';
import {
  DEFAULT_MIME_TYPES,
  envSchema,
  type FilesOptions,
  filesOptionsSchema,
  MCP_SCOPES,
  SMART_CROP_RATIO_MESSAGE,
} from './schema.js';

/** @experimental An MCP scope (ADR 0038). */
export type McpConfigScope = (typeof MCP_SCOPES)[number];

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

const PLACEHOLDER_FORMATS_MESSAGE =
  'FILEVORA_PLACEHOLDER_FORMATS accepts thumbhash and blurhash.';

/** Parse comma-separated placeholder hash formats from env or config. */
export function normalizePlaceholderFormats(
  items: readonly string[],
): Array<'thumbhash' | 'blurhash'> {
  const known = new Set(['thumbhash', 'blurhash']);
  if (items.some((item) => !known.has(item))) {
    throw fail('INVALID_CONFIG', { message: PLACEHOLDER_FORMATS_MESSAGE });
  }
  const order: Array<'thumbhash' | 'blurhash'> = ['thumbhash', 'blurhash'];
  return order.filter((format) => items.includes(format));
}

function parsePlaceholderFormatsFromEnv(
  value: string,
): Array<'thumbhash' | 'blurhash'> {
  if (value.trim() === '') return [];
  return normalizePlaceholderFormats(splitList(value));
}

/** Map `FILEVORA_*` and `REDIS_URL` environment variables into the typed options object. */
function optionsFromEnv(env: NodeJS.ProcessEnv): FilesOptions {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw invalidConfig(parsed.error);
  }
  const e = parsed.data;
  const mime = e.FILEVORA_ALLOWED_MIME_TYPES?.split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const aiCost = e.FILEVORA_DIAGNOSTICS_AI_MAX_COST_USD;
  const signingSecrets = splitSecrets(e.FILEVORA_SIGNING_SECRET);
  return {
    ...(e.FILEVORA_ENV ? { env: e.FILEVORA_ENV } : {}),
    ...(e.FILEVORA_RUNTIME ? { runtime: e.FILEVORA_RUNTIME } : {}),
    ...(e.FILEVORA_SINGLE_HOST_ACK !== undefined
      ? { singleHostAcknowledged: e.FILEVORA_SINGLE_HOST_ACK }
      : {}),
    ...(e.FILEVORA_CONFIG_STRICT !== undefined
      ? { strict: e.FILEVORA_CONFIG_STRICT }
      : {}),
    ...(e.FILEVORA_PUBLIC_BASE_URL
      ? { publicBaseUrl: e.FILEVORA_PUBLIC_BASE_URL }
      : {}),
    ...(signingSecrets.length > 0 ? { signingSecrets } : {}),
    database: {
      ...(e.FILEVORA_DATABASE_URL ? { url: e.FILEVORA_DATABASE_URL } : {}),
      ...(e.FILEVORA_DATABASE_SCHEMA
        ? { schema: e.FILEVORA_DATABASE_SCHEMA }
        : {}),
      ...(e.FILEVORA_AUTO_MIGRATE !== undefined
        ? { autoMigrate: e.FILEVORA_AUTO_MIGRATE }
        : {}),
    },
    queue: {
      ...(e.REDIS_URL ? { redisUrl: e.REDIS_URL } : {}),
      ...(e.FILEVORA_JOB_MAX_ATTEMPTS !== undefined
        ? { maxAttempts: e.FILEVORA_JOB_MAX_ATTEMPTS }
        : {}),
      ...(e.FILEVORA_JOB_LEASE_SECONDS !== undefined
        ? { leaseSeconds: e.FILEVORA_JOB_LEASE_SECONDS }
        : {}),
      ...(e.FILEVORA_JOB_TIMEOUT_SECONDS !== undefined
        ? { timeoutSeconds: e.FILEVORA_JOB_TIMEOUT_SECONDS }
        : {}),
      ...(e.FILEVORA_JOB_BACKOFF_BASE_MS !== undefined
        ? { backoffBaseMs: e.FILEVORA_JOB_BACKOFF_BASE_MS }
        : {}),
    },
    storage: {
      s3: {
        ...(e.FILEVORA_S3_ENDPOINT ? { endpoint: e.FILEVORA_S3_ENDPOINT } : {}),
        ...(e.FILEVORA_S3_REGION ? { region: e.FILEVORA_S3_REGION } : {}),
        ...(e.FILEVORA_S3_BUCKET ? { bucket: e.FILEVORA_S3_BUCKET } : {}),
        ...(e.FILEVORA_S3_ACCESS_KEY_ID
          ? { accessKeyId: e.FILEVORA_S3_ACCESS_KEY_ID }
          : {}),
        ...(e.FILEVORA_S3_SECRET_ACCESS_KEY
          ? { secretAccessKey: e.FILEVORA_S3_SECRET_ACCESS_KEY }
          : {}),
        ...(e.FILEVORA_S3_SESSION_TOKEN
          ? { sessionToken: e.FILEVORA_S3_SESSION_TOKEN }
          : {}),
        ...(e.FILEVORA_S3_FORCE_PATH_STYLE !== undefined
          ? { forcePathStyle: e.FILEVORA_S3_FORCE_PATH_STYLE }
          : {}),
        ...(e.FILEVORA_S3_MULTIPART_THRESHOLD_BYTES !== undefined
          ? {
              multipartThresholdBytes: e.FILEVORA_S3_MULTIPART_THRESHOLD_BYTES,
            }
          : {}),
        ...(e.FILEVORA_S3_PART_SIZE_BYTES !== undefined
          ? { partSizeBytes: e.FILEVORA_S3_PART_SIZE_BYTES }
          : {}),
        ...(e.FILEVORA_S3_SIGNED_URL_TTL_SECONDS !== undefined
          ? { signedUrlTtlSeconds: e.FILEVORA_S3_SIGNED_URL_TTL_SECONDS }
          : {}),
        ...(e.FILEVORA_S3_UPLOAD_GRANT_TTL_SECONDS !== undefined
          ? { uploadGrantTtlSeconds: e.FILEVORA_S3_UPLOAD_GRANT_TTL_SECONDS }
          : {}),
      },
    },
    processing: {
      ...(e.FILEVORA_PROCESSING_MODE
        ? { mode: e.FILEVORA_PROCESSING_MODE }
        : {}),
      ...(e.FILEVORA_WORKER_AUTOSPAWN !== undefined
        ? { spawn: e.FILEVORA_WORKER_AUTOSPAWN ? 'on-demand' : 'never' }
        : {}),
      ...(e.FILEVORA_WORKER_CONCURRENCY !== undefined
        ? { concurrency: e.FILEVORA_WORKER_CONCURRENCY }
        : {}),
      ...(e.FILEVORA_WORKER_TEMP_DIR
        ? { tempDir: e.FILEVORA_WORKER_TEMP_DIR }
        : {}),
      ...(e.FILEVORA_WORKER_TEMP_MAX_BYTES !== undefined
        ? { tempMaxBytes: e.FILEVORA_WORKER_TEMP_MAX_BYTES }
        : {}),
      ...(e.FILEVORA_WORKER_SHUTDOWN_GRACE_MS !== undefined
        ? { shutdownGraceMs: e.FILEVORA_WORKER_SHUTDOWN_GRACE_MS }
        : {}),
      ...(e.FILEVORA_FFMPEG_PATH ? { ffmpegPath: e.FILEVORA_FFMPEG_PATH } : {}),
      ...(e.FILEVORA_FFPROBE_PATH
        ? { ffprobePath: e.FILEVORA_FFPROBE_PATH }
        : {}),
      ...(e.FILEVORA_VIDEO_MAX_DURATION_SECONDS !== undefined
        ? { videoMaxDurationSeconds: e.FILEVORA_VIDEO_MAX_DURATION_SECONDS }
        : {}),
      ...(e.FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT !== undefined
        ? { videoMaxOutputHeight: e.FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT }
        : {}),
      ...(e.FILEVORA_IMAGE_MAX_PIXELS !== undefined
        ? { imageMaxPixels: e.FILEVORA_IMAGE_MAX_PIXELS }
        : {}),
    },
    ...(e.FILEVORA_UPLOAD_CHUNK_BYTES !== undefined ||
    e.FILEVORA_UPLOAD_TTL_SECONDS !== undefined
      ? {
          upload: {
            ...(e.FILEVORA_UPLOAD_CHUNK_BYTES !== undefined
              ? { chunkBytes: e.FILEVORA_UPLOAD_CHUNK_BYTES }
              : {}),
            ...(e.FILEVORA_UPLOAD_TTL_SECONDS !== undefined
              ? { ttlSeconds: e.FILEVORA_UPLOAD_TTL_SECONDS }
              : {}),
          },
        }
      : {}),
    delivery: {
      ...(e.FILEVORA_DELIVERY_URL_TTL_SECONDS !== undefined
        ? { urlTtlSeconds: e.FILEVORA_DELIVERY_URL_TTL_SECONDS }
        : {}),
      ...(e.FILEVORA_ACCESS_LOGGING_ENABLED !== undefined
        ? { accessLoggingEnabled: e.FILEVORA_ACCESS_LOGGING_ENABLED }
        : {}),
      ...(e.FILEVORA_DELIVERY_URL_CACHE_ENABLED !== undefined
        ? { cacheEnabled: e.FILEVORA_DELIVERY_URL_CACHE_ENABLED }
        : {}),
      ...(e.FILEVORA_DELIVERY_URL_CACHE_TTL_SECONDS !== undefined
        ? { cacheTtlSeconds: e.FILEVORA_DELIVERY_URL_CACHE_TTL_SECONDS }
        : {}),
    },
    retention: {
      ...(e.FILEVORA_RETENTION_ENABLED !== undefined
        ? { enabled: e.FILEVORA_RETENTION_ENABLED }
        : {}),
      ...(e.FILEVORA_RETENTION_MAX_AGE_DAYS !== undefined
        ? { maxAgeDays: e.FILEVORA_RETENTION_MAX_AGE_DAYS }
        : {}),
      ...(e.FILEVORA_UNUSED_RETENTION_DAYS !== undefined
        ? { unusedAfterDays: e.FILEVORA_UNUSED_RETENTION_DAYS }
        : {}),
      ...(e.FILEVORA_INACTIVITY_EVIDENCE
        ? { inactivityEvidence: e.FILEVORA_INACTIVITY_EVIDENCE }
        : {}),
      ...(e.FILEVORA_RETENTION_GRACE_DAYS !== undefined
        ? { gracePeriodDays: e.FILEVORA_RETENTION_GRACE_DAYS }
        : {}),
      ...(e.FILEVORA_CLEANUP_INTERVAL_MINUTES !== undefined
        ? { cleanupIntervalMinutes: e.FILEVORA_CLEANUP_INTERVAL_MINUTES }
        : {}),
    },
    trash: {
      ...(e.FILEVORA_TRASH_ENABLED !== undefined
        ? { enabled: e.FILEVORA_TRASH_ENABLED }
        : {}),
      ...(e.FILEVORA_TRASH_RETENTION_DAYS !== undefined
        ? { retentionDays: e.FILEVORA_TRASH_RETENTION_DAYS }
        : {}),
    },
    dedup: {
      ...(e.FILEVORA_DEDUP_MODE ? { mode: e.FILEVORA_DEDUP_MODE } : {}),
      ...(e.FILEVORA_DEDUP_SCOPE ? { scope: e.FILEVORA_DEDUP_SCOPE } : {}),
      ...(e.FILEVORA_DEDUP_INSTANT_UPLOAD !== undefined
        ? { instantUpload: e.FILEVORA_DEDUP_INSTANT_UPLOAD }
        : {}),
      ...(e.FILEVORA_DEDUP_DISCLOSE !== undefined
        ? { discloseToUploader: e.FILEVORA_DEDUP_DISCLOSE }
        : {}),
      ...(e.FILEVORA_DEDUP_REUSE_DESCRIPTIONS !== undefined
        ? { reuseDescriptions: e.FILEVORA_DEDUP_REUSE_DESCRIPTIONS }
        : {}),
    },
    ...(e.FILEVORA_BULK_MAX_SYNC_ITEMS !== undefined ||
    e.FILEVORA_BULK_MAX_ITEMS !== undefined ||
    e.FILEVORA_BULK_CONCURRENCY !== undefined
      ? {
          bulk: {
            ...(e.FILEVORA_BULK_MAX_SYNC_ITEMS !== undefined
              ? { maxSyncItems: e.FILEVORA_BULK_MAX_SYNC_ITEMS }
              : {}),
            ...(e.FILEVORA_BULK_MAX_ITEMS !== undefined
              ? { maxItems: e.FILEVORA_BULK_MAX_ITEMS }
              : {}),
            ...(e.FILEVORA_BULK_CONCURRENCY !== undefined
              ? { concurrency: e.FILEVORA_BULK_CONCURRENCY }
              : {}),
          },
        }
      : {}),
    ...(e.FILEVORA_ARCHIVE_MAX_FILES !== undefined ||
    e.FILEVORA_ARCHIVE_MAX_BYTES !== undefined ||
    e.FILEVORA_ARCHIVE_MAX_CONCURRENT !== undefined ||
    e.FILEVORA_ARCHIVE_URL_TTL_SECONDS !== undefined ||
    e.FILEVORA_ARCHIVE_PREPARED_TTL_HOURS !== undefined
      ? {
          archive: {
            ...(e.FILEVORA_ARCHIVE_MAX_FILES !== undefined
              ? { maxFiles: e.FILEVORA_ARCHIVE_MAX_FILES }
              : {}),
            ...(e.FILEVORA_ARCHIVE_MAX_BYTES !== undefined
              ? { maxBytes: e.FILEVORA_ARCHIVE_MAX_BYTES }
              : {}),
            ...(e.FILEVORA_ARCHIVE_MAX_CONCURRENT !== undefined
              ? { maxConcurrentPerTenant: e.FILEVORA_ARCHIVE_MAX_CONCURRENT }
              : {}),
            ...(e.FILEVORA_ARCHIVE_URL_TTL_SECONDS !== undefined
              ? { urlTtlSeconds: e.FILEVORA_ARCHIVE_URL_TTL_SECONDS }
              : {}),
            ...(e.FILEVORA_ARCHIVE_PREPARED_TTL_HOURS !== undefined
              ? { preparedTtlHours: e.FILEVORA_ARCHIVE_PREPARED_TTL_HOURS }
              : {}),
          },
        }
      : {}),
    ...(e.FILEVORA_PLACEHOLDERS_ENABLED !== undefined ||
    e.FILEVORA_PLACEHOLDER_FORMATS !== undefined ||
    e.FILEVORA_PLACEHOLDER_DOMINANT_COLOR !== undefined ||
    e.FILEVORA_PLACEHOLDER_PALETTE !== undefined ||
    e.FILEVORA_PLACEHOLDER_PDF !== undefined ||
    e.FILEVORA_PLACEHOLDER_INLINE_MAX_BYTES !== undefined
      ? {
          placeholders: {
            ...(e.FILEVORA_PLACEHOLDERS_ENABLED !== undefined
              ? { enabled: e.FILEVORA_PLACEHOLDERS_ENABLED }
              : {}),
            ...(e.FILEVORA_PLACEHOLDER_FORMATS !== undefined
              ? {
                  formats: parsePlaceholderFormatsFromEnv(
                    e.FILEVORA_PLACEHOLDER_FORMATS,
                  ),
                }
              : {}),
            ...(e.FILEVORA_PLACEHOLDER_DOMINANT_COLOR !== undefined
              ? { dominantColor: e.FILEVORA_PLACEHOLDER_DOMINANT_COLOR }
              : {}),
            ...(e.FILEVORA_PLACEHOLDER_PALETTE !== undefined
              ? { palette: e.FILEVORA_PLACEHOLDER_PALETTE }
              : {}),
            ...(e.FILEVORA_PLACEHOLDER_PDF !== undefined
              ? { pdf: e.FILEVORA_PLACEHOLDER_PDF }
              : {}),
            ...(e.FILEVORA_PLACEHOLDER_INLINE_MAX_BYTES !== undefined
              ? { inlineMaxBytes: e.FILEVORA_PLACEHOLDER_INLINE_MAX_BYTES }
              : {}),
          },
        }
      : {}),
    ...(e.FILEVORA_SMART_CROP_ENABLED !== undefined ||
    e.FILEVORA_SMART_CROP_RATIO_SET !== undefined ||
    e.FILEVORA_SMART_CROP_MIN_TRIM !== undefined ||
    e.FILEVORA_SMART_CROP_DETECTOR !== undefined ||
    e.FILEVORA_SMART_CROP_VERSIONS !== undefined ||
    e.FILEVORA_SMART_CROP_USE_DESCRIPTIONS !== undefined
      ? {
          smartCrop: {
            ...(e.FILEVORA_SMART_CROP_ENABLED !== undefined
              ? { enabled: e.FILEVORA_SMART_CROP_ENABLED }
              : {}),
            ...(e.FILEVORA_SMART_CROP_RATIO_SET !== undefined
              ? { ratioSet: e.FILEVORA_SMART_CROP_RATIO_SET }
              : {}),
            ...(e.FILEVORA_SMART_CROP_MIN_TRIM !== undefined
              ? { minTrim: e.FILEVORA_SMART_CROP_MIN_TRIM }
              : {}),
            ...(e.FILEVORA_SMART_CROP_DETECTOR !== undefined
              ? { detector: e.FILEVORA_SMART_CROP_DETECTOR }
              : {}),
            ...(e.FILEVORA_SMART_CROP_VERSIONS !== undefined
              ? {
                  versions: parseSmartCropVersions(
                    e.FILEVORA_SMART_CROP_VERSIONS,
                  ),
                }
              : {}),
            ...(e.FILEVORA_SMART_CROP_USE_DESCRIPTIONS !== undefined
              ? {
                  useDescriptions: e.FILEVORA_SMART_CROP_USE_DESCRIPTIONS,
                }
              : {}),
          },
        }
      : {}),
    ...(e.FILEVORA_USAGE_CACHE_TTL_SECONDS !== undefined
      ? { usage: { cacheTtlSeconds: e.FILEVORA_USAGE_CACHE_TTL_SECONDS } }
      : {}),
    ...(e.FILEVORA_JOB_HISTORY_DAYS !== undefined ||
    e.FILEVORA_JOB_FAILED_RETENTION_DAYS !== undefined
      ? {
          jobs: {
            ...(e.FILEVORA_JOB_HISTORY_DAYS !== undefined
              ? { historyDays: e.FILEVORA_JOB_HISTORY_DAYS }
              : {}),
            ...(e.FILEVORA_JOB_FAILED_RETENTION_DAYS !== undefined
              ? { failedRetentionDays: e.FILEVORA_JOB_FAILED_RETENTION_DAYS }
              : {}),
          },
        }
      : {}),
    ...(e.FILEVORA_EVENTS_RETENTION_DAYS !== undefined ||
    e.FILEVORA_EVENTS_MAX_WAIT_SECONDS !== undefined
      ? {
          events: {
            ...(e.FILEVORA_EVENTS_RETENTION_DAYS !== undefined
              ? { retentionDays: e.FILEVORA_EVENTS_RETENTION_DAYS }
              : {}),
            ...(e.FILEVORA_EVENTS_MAX_WAIT_SECONDS !== undefined
              ? { maxWaitSeconds: e.FILEVORA_EVENTS_MAX_WAIT_SECONDS }
              : {}),
          },
        }
      : {}),
    ...(e.FILEVORA_DESCRIBE_FILES !== undefined ||
    e.FILEVORA_GEMINI_API_KEY ||
    e.FILEVORA_GEMINI_MODEL ||
    e.FILEVORA_DESCRIBE_VIDEO_HEIGHT !== undefined
      ? {
          descriptions: {
            ...(e.FILEVORA_DESCRIBE_FILES !== undefined
              ? { enabled: e.FILEVORA_DESCRIBE_FILES }
              : {}),
            ...(e.FILEVORA_GEMINI_API_KEY
              ? { apiKey: e.FILEVORA_GEMINI_API_KEY }
              : {}),
            ...(e.FILEVORA_GEMINI_MODEL
              ? { model: e.FILEVORA_GEMINI_MODEL }
              : {}),
            ...(e.FILEVORA_DESCRIBE_VIDEO_HEIGHT !== undefined
              ? { videoHeight: e.FILEVORA_DESCRIBE_VIDEO_HEIGHT }
              : {}),
          },
        }
      : {}),
    ...(e.FILEVORA_EMBEDDING_MODEL ||
    e.FILEVORA_EMBEDDING_DIMENSIONS !== undefined ||
    e.FILEVORA_SEMANTIC_SEARCH_MIN_SCORE !== undefined ||
    e.FILEVORA_SEMANTIC_SEARCH_MAX_RESULTS !== undefined
      ? {
          search: {
            ...(e.FILEVORA_EMBEDDING_MODEL
              ? { embeddingModel: e.FILEVORA_EMBEDDING_MODEL }
              : {}),
            ...(e.FILEVORA_EMBEDDING_DIMENSIONS !== undefined
              ? { embeddingDimensions: e.FILEVORA_EMBEDDING_DIMENSIONS }
              : {}),
            ...(e.FILEVORA_SEMANTIC_SEARCH_MIN_SCORE !== undefined
              ? { minScore: e.FILEVORA_SEMANTIC_SEARCH_MIN_SCORE }
              : {}),
            ...(e.FILEVORA_SEMANTIC_SEARCH_MAX_RESULTS !== undefined
              ? { maxResults: e.FILEVORA_SEMANTIC_SEARCH_MAX_RESULTS }
              : {}),
          },
        }
      : {}),
    ...hlsOptionsFromEnv(e),
    ...telemetryOptionsFromEnv(e),
    ...mcpOptionsFromEnv(e),
    diagnostics: {
      ...(e.FILEVORA_DIAGNOSTICS_AI_ENABLED !== undefined
        ? { aiEnabled: e.FILEVORA_DIAGNOSTICS_AI_ENABLED }
        : {}),
      ...(e.FILEVORA_DIAGNOSTICS_AI_PROVIDER
        ? { aiProvider: e.FILEVORA_DIAGNOSTICS_AI_PROVIDER }
        : {}),
      ...(e.FILEVORA_DIAGNOSTICS_AI_MODEL
        ? { aiModel: e.FILEVORA_DIAGNOSTICS_AI_MODEL }
        : {}),
      ...(aiCost !== undefined ? { aiMaxCostUsd: Number(aiCost) } : {}),
      ...(e.FILEVORA_DIAGNOSTICS_AI_REDACT !== undefined
        ? { aiRedact: e.FILEVORA_DIAGNOSTICS_AI_REDACT }
        : {}),
    },
    ...(e.FILEVORA_EXIF_STRIP ||
    e.FILEVORA_TYPE_MAX_BYTES ||
    e.FILEVORA_MALWARE_SCAN ||
    e.FILEVORA_CLAMAV_HOST ||
    e.FILEVORA_CLAMAV_PORT !== undefined
      ? {
          safety: {
            ...(e.FILEVORA_EXIF_STRIP ? { exif: e.FILEVORA_EXIF_STRIP } : {}),
            ...(e.FILEVORA_TYPE_MAX_BYTES
              ? { typeMaxBytes: parseTypeLimits(e.FILEVORA_TYPE_MAX_BYTES) }
              : {}),
            ...(e.FILEVORA_MALWARE_SCAN
              ? { malwareScan: e.FILEVORA_MALWARE_SCAN }
              : {}),
            ...(e.FILEVORA_CLAMAV_HOST
              ? { clamavHost: e.FILEVORA_CLAMAV_HOST }
              : {}),
            ...(e.FILEVORA_CLAMAV_PORT !== undefined
              ? { clamavPort: e.FILEVORA_CLAMAV_PORT }
              : {}),
          },
        }
      : {}),
    ...(e.FILEVORA_REMOTE_MAX_BYTES !== undefined ||
    e.FILEVORA_REMOTE_CONNECT_TIMEOUT_MS !== undefined ||
    e.FILEVORA_REMOTE_TIMEOUT_MS !== undefined ||
    e.FILEVORA_REMOTE_MAX_REDIRECTS !== undefined ||
    e.FILEVORA_REMOTE_ALLOWED_PORTS !== undefined ||
    e.FILEVORA_REMOTE_ALLOW_PRIVATE !== undefined ||
    e.FILEVORA_REMOTE_HOST_ALLOW !== undefined ||
    e.FILEVORA_REMOTE_HOST_DENY !== undefined
      ? {
          remote: {
            ...(e.FILEVORA_REMOTE_MAX_BYTES !== undefined
              ? { maxBytes: e.FILEVORA_REMOTE_MAX_BYTES }
              : {}),
            ...(e.FILEVORA_REMOTE_CONNECT_TIMEOUT_MS !== undefined
              ? { connectTimeoutMs: e.FILEVORA_REMOTE_CONNECT_TIMEOUT_MS }
              : {}),
            ...(e.FILEVORA_REMOTE_TIMEOUT_MS !== undefined
              ? { timeoutMs: e.FILEVORA_REMOTE_TIMEOUT_MS }
              : {}),
            ...(e.FILEVORA_REMOTE_MAX_REDIRECTS !== undefined
              ? { maxRedirects: e.FILEVORA_REMOTE_MAX_REDIRECTS }
              : {}),
            ...(e.FILEVORA_REMOTE_ALLOWED_PORTS
              ? {
                  allowedPorts: e.FILEVORA_REMOTE_ALLOWED_PORTS.split(',')
                    .map((item) => Number(item.trim()))
                    .filter((item) => Number.isInteger(item)),
                }
              : {}),
            ...(e.FILEVORA_REMOTE_ALLOW_PRIVATE !== undefined
              ? { allowPrivate: e.FILEVORA_REMOTE_ALLOW_PRIVATE }
              : {}),
            ...(e.FILEVORA_REMOTE_HOST_ALLOW
              ? { allowHosts: splitList(e.FILEVORA_REMOTE_HOST_ALLOW) }
              : {}),
            ...(e.FILEVORA_REMOTE_HOST_DENY
              ? { denyHosts: splitList(e.FILEVORA_REMOTE_HOST_DENY) }
              : {}),
          },
        }
      : {}),
    webhooks: {
      ...(e.FILEVORA_WEBHOOKS_ALLOW_LOOPBACK !== undefined
        ? { allowLoopback: e.FILEVORA_WEBHOOKS_ALLOW_LOOPBACK }
        : {}),
      ...(e.FILEVORA_WEBHOOK_URL ? { url: e.FILEVORA_WEBHOOK_URL } : {}),
      ...(e.FILEVORA_WEBHOOK_SECRET
        ? { secret: e.FILEVORA_WEBHOOK_SECRET }
        : {}),
    },
    defaults: {
      ...(e.FILEVORA_DEFAULT_VISIBILITY
        ? { visibility: e.FILEVORA_DEFAULT_VISIBILITY }
        : {}),
      ...(e.FILEVORA_KEEP_ORIGINAL !== undefined
        ? { preserveOriginal: e.FILEVORA_KEEP_ORIGINAL }
        : {}),
      ...(e.FILEVORA_DEFAULT_PRESET
        ? { preset: e.FILEVORA_DEFAULT_PRESET }
        : {}),
      ...(e.FILEVORA_THUMBNAIL_WIDTH
        ? { thumbnailWidth: Number(e.FILEVORA_THUMBNAIL_WIDTH) as 320 | 480 }
        : {}),
      ...(e.FILEVORA_MAX_FILE_BYTES !== undefined
        ? { maxFileBytes: e.FILEVORA_MAX_FILE_BYTES }
        : {}),
      ...(mime && mime.length > 0 ? { allowedMimeTypes: mime } : {}),
      ...(e.FILEVORA_MAX_FILES_PER_BATCH !== undefined
        ? { maxFilesPerBatch: e.FILEVORA_MAX_FILES_PER_BATCH }
        : {}),
      ...(e.FILEVORA_TENANT_QUOTA_BYTES !== undefined
        ? { tenantQuotaBytes: e.FILEVORA_TENANT_QUOTA_BYTES }
        : {}),
      ...(e.FILEVORA_ALLOW_PUBLIC_FILES !== undefined
        ? { allowPublicFiles: e.FILEVORA_ALLOW_PUBLIC_FILES }
        : {}),
      ...(e.FILEVORA_FOLDERS !== undefined
        ? { folders: e.FILEVORA_FOLDERS }
        : {}),
    },
    ...(e.FILEVORA_PRESETS
      ? {
          presets: parsePresetJson(
            e.FILEVORA_PRESETS,
          ) as FilesOptions['presets'],
        }
      : {}),
  };
}

type ParsedEnv = ReturnType<typeof envSchema.parse>;

/** OpenTelemetry env vars (experimental, ADR 0037). */
function telemetryOptionsFromEnv(
  e: ParsedEnv,
): Pick<FilesOptions, 'telemetry'> {
  const flags = {
    enabled: e.FILEVORA_OTEL_ENABLED,
    recordIds: e.FILEVORA_OTEL_RECORD_IDS,
    recordTenant: e.FILEVORA_OTEL_RECORD_TENANT,
    metricTenantAttribute: e.FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE,
    segmentSpans: e.FILEVORA_OTEL_SEGMENT_SPANS,
    propagateWebhooks: e.FILEVORA_OTEL_PROPAGATE_WEBHOOKS,
    setupModule: e.FILEVORA_TELEMETRY_SETUP,
  };
  const set = Object.fromEntries(
    Object.entries(flags).filter(([, value]) => value !== undefined),
  );
  return Object.keys(set).length === 0 ? {} : { telemetry: set };
}

const MCP_SCOPES_MESSAGE = 'FILEVORA_MCP_SCOPES accepts read, write, delivery.';

/**
 * Validates, deduplicates, and orders MCP scopes (read, write, delivery).
 * Throws `INVALID_CONFIG` with `message` on an unknown scope; the message
 * never echoes the value.
 */
export function normalizeMcpScopes(
  items: readonly string[],
  message: string = MCP_SCOPES_MESSAGE,
): McpConfigScope[] {
  const known = new Set<string>(MCP_SCOPES);
  if (items.some((item) => !known.has(item))) {
    throw fail('INVALID_CONFIG', { message });
  }
  return MCP_SCOPES.filter((scope) => items.includes(scope));
}

/** MCP env vars (experimental, ADR 0038). Messages name the variable and never echo its value. */
function mcpOptionsFromEnv(e: ParsedEnv): Pick<FilesOptions, 'mcp'> {
  const scopes = e.FILEVORA_MCP_SCOPES
    ? splitList(e.FILEVORA_MCP_SCOPES)
    : undefined;
  if (scopes && scopes.length === 0) {
    throw fail('INVALID_CONFIG', { message: MCP_SCOPES_MESSAGE });
  }
  const origins = e.FILEVORA_MCP_ALLOWED_ORIGINS
    ? splitList(e.FILEVORA_MCP_ALLOWED_ORIGINS)
    : undefined;
  const values = {
    tenant: e.FILEVORA_MCP_TENANT,
    principal: e.FILEVORA_MCP_PRINCIPAL,
    owner: e.FILEVORA_MCP_OWNER,
    scopes: scopes ? normalizeMcpScopes(scopes) : undefined,
    maxUrlTtlSeconds: e.FILEVORA_MCP_MAX_URL_TTL_SECONDS,
    allowedOrigins: origins && origins.length > 0 ? origins : undefined,
    rateLimitPerMinute: e.FILEVORA_MCP_RATE_LIMIT_PER_MINUTE,
    limitsOnRedisError: e.FILEVORA_MCP_LIMITS_ON_REDIS_ERROR,
    uploadRoot: e.FILEVORA_MCP_UPLOAD_ROOT,
    maxResults: e.FILEVORA_MCP_MAX_RESULTS,
    maxConcurrentOperations: e.FILEVORA_MCP_MAX_CONCURRENT_OPERATIONS,
    maxTextBytes: e.FILEVORA_MCP_MAX_TEXT_BYTES,
    maxUploadBytes: e.FILEVORA_MCP_MAX_UPLOAD_BYTES,
  };
  const set = Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  );
  return Object.keys(set).length === 0 ? {} : { mcp: set };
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

/** HLS env vars (experimental). Messages name the variable and never echo its value. */
function hlsOptionsFromEnv(e: ParsedEnv): Pick<FilesOptions, 'hls'> {
  if (
    e.FILEVORA_HLS_RENDITIONS === undefined &&
    e.FILEVORA_HLS_SEGMENT_SECONDS === undefined &&
    e.FILEVORA_HLS_SEGMENT_DELIVERY === undefined &&
    e.FILEVORA_HLS_URL_TTL_SECONDS === undefined &&
    e.FILEVORA_HLS_SEGMENT_URL_TTL_SECONDS === undefined &&
    e.FILEVORA_HLS_BITRATES === undefined
  ) {
    return {};
  }
  return {
    hls: {
      ...(e.FILEVORA_HLS_RENDITIONS
        ? { defaultRenditions: parseRenditionList(e.FILEVORA_HLS_RENDITIONS) }
        : {}),
      ...(e.FILEVORA_HLS_SEGMENT_SECONDS !== undefined
        ? { segmentSeconds: e.FILEVORA_HLS_SEGMENT_SECONDS }
        : {}),
      ...(e.FILEVORA_HLS_SEGMENT_DELIVERY
        ? { segmentDelivery: e.FILEVORA_HLS_SEGMENT_DELIVERY }
        : {}),
      ...(e.FILEVORA_HLS_URL_TTL_SECONDS !== undefined
        ? { urlTtlSeconds: e.FILEVORA_HLS_URL_TTL_SECONDS }
        : {}),
      ...(e.FILEVORA_HLS_SEGMENT_URL_TTL_SECONDS !== undefined
        ? { segmentUrlTtlSeconds: e.FILEVORA_HLS_SEGMENT_URL_TTL_SECONDS }
        : {}),
      ...(e.FILEVORA_HLS_BITRATES
        ? { bitrates: parseBitrateTable(e.FILEVORA_HLS_BITRATES) }
        : {}),
    },
  };
}

function parseRenditionList(value: string): number[] {
  const items = splitList(value);
  if (items.length === 0 || items.some((item) => !/^\d+$/.test(item))) {
    throw fail('INVALID_CONFIG', {
      message:
        'FILEVORA_HLS_RENDITIONS must be a comma-separated list of integers such as 360,720,1080.',
    });
  }
  return items.map((item) => Number(item));
}

function parseBitrateTable(value: string): Record<string, number> {
  const message =
    'FILEVORA_HLS_BITRATES must be a JSON object mapping a short side to bits per second, such as {"720":3000000}.';
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw fail('INVALID_CONFIG', { message });
  }
  if (!isRecord(parsed)) throw fail('INVALID_CONFIG', { message });
  const table: Record<string, number> = {};
  for (const [key, bps] of Object.entries(parsed)) {
    if (typeof bps !== 'number') throw fail('INVALID_CONFIG', { message });
    table[key] = bps;
  }
  return table;
}

const THUMBNAIL_WIDTH_MESSAGE =
  'FILEVORA_THUMBNAIL_WIDTH and defaults.thumbnailWidth must be 320 or 480.';

function invalidConfig(
  error: ZodError,
  prefix: readonly string[] = [],
): ReturnType<typeof fail> {
  const thumbnail = error.issues.some((issue) =>
    issue.path.some(
      (part) =>
        part === 'FILEVORA_THUMBNAIL_WIDTH' || part === 'thumbnailWidth',
    ),
  );
  const ratioSet = error.issues.some((issue) =>
    issue.path.some(
      (part) => part === 'FILEVORA_SMART_CROP_RATIO_SET' || part === 'ratioSet',
    ),
  );
  return fail('INVALID_CONFIG', {
    ...(thumbnail ? { message: THUMBNAIL_WIDTH_MESSAGE } : {}),
    ...(ratioSet ? { message: SMART_CROP_RATIO_MESSAGE } : {}),
    context: {
      issues: error.issues.slice(0, 8).map((issue) => ({
        path: [...prefix, ...issue.path].join('.'),
        code: issue.code,
        message: issue.message,
      })),
    },
  });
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

function splitSecrets(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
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
