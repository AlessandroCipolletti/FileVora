import type { ZodError } from 'zod';
import { fail } from '../errors/error.js';
import { parsePresetJson } from '../presets/schema.js';
import { parseTypeLimits } from '../safety/limits.js';
import { parseSmartCropVersions } from '../smart-crop/config.js';
import {
  MCP_SCOPES,
  SMART_CROP_RATIO_MESSAGE,
  envSchema,
  type FilesOptions,
} from './schema.js';

/** @experimental An MCP scope (ADR 0038). */
export type McpConfigScope = (typeof MCP_SCOPES)[number];

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
export function optionsFromEnv(env: NodeJS.ProcessEnv): FilesOptions {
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
export function mcpOptionsFromEnv(e: ParsedEnv): Pick<FilesOptions, 'mcp'> {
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

export function invalidConfig(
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

function splitSecrets(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}
