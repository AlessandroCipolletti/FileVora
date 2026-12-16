import { z } from 'zod';
import type { MalwareScanner } from '../safety/scan.js';
import { customPresetsSchema } from '../presets/schema.js';
import type {
  TelemetryMeterProvider,
  TelemetryTracerProvider,
} from '../telemetry/types.js';

const byteString = z
  .string()
  .regex(/^\d+$/)
  .transform((value) => Number(value));
const fractionString = z
  .string()
  .regex(/^(?:\d+\.?\d*|\.\d+)$/)
  .transform((value) => Number(value));
const boolString = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

/** Invalid `smartCrop.ratioSet` / `FILEVORA_SMART_CROP_RATIO_SET`. Names both sets. */
export const SMART_CROP_RATIO_MESSAGE =
  'Smart crop ratio set must be 16:9 or 4:3.';

const smartCropRatioSet = z.enum(['16:9', '4:3'], {
  errorMap: () => ({ message: SMART_CROP_RATIO_MESSAGE }),
});

/** @experimental MCP scopes (ADR 0038), in their canonical order. */
export const MCP_SCOPES = ['read', 'write', 'delivery'] as const;

/** Longest accepted MCP tenant, principal, or owner id. */
export const MCP_IDENTIFIER_MAX = 256;
/** Control characters are never accepted in an MCP identity value. */
// eslint-disable-next-line no-control-regex
export const MCP_IDENTIFIER_FORBIDDEN = /[\u0000-\u001f\u007f]/;

const mcpIdentifier = z
  .string()
  .min(1)
  .max(MCP_IDENTIFIER_MAX)
  .refine((value) => !MCP_IDENTIFIER_FORBIDDEN.test(value), {
    message: 'must not contain control characters',
  });

export const DEFAULT_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/webm',
  'audio/ogg',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
] as const;

export const filesOptionsSchema = z
  .object({
    env: z.enum(['development', 'test', 'production']).optional(),
    runtime: z.enum(['long-running', 'serverless', 'edge']).optional(),
    singleHostAcknowledged: z.boolean().optional(),
    strict: z.boolean().optional(),
    publicBaseUrl: z.string().url().optional(),
    signingSecret: z.string().min(16).optional(),
    signingSecrets: z.array(z.string().min(16)).max(8).optional(),
    database: z
      .object({
        url: z.string().min(1).optional(),
        schema: z
          .string()
          .regex(/^[a-z_][a-z0-9_]*$/i)
          .optional(),
        autoMigrate: z.boolean().optional(),
      })
      .strict()
      .optional(),
    queue: z
      .object({
        redisUrl: z.string().min(1).optional(),
        maxAttempts: z.number().int().min(1).max(20).optional(),
        leaseSeconds: z.number().int().min(1).max(3600).optional(),
        timeoutSeconds: z.number().int().min(1).max(86_400).optional(),
        backoffBaseMs: z.number().int().min(100).max(60_000).optional(),
      })
      .strict()
      .optional(),
    storage: z
      .object({
        s3: z
          .object({
            endpoint: z.string().url().optional(),
            region: z.string().min(1).optional(),
            bucket: z.string().min(1).optional(),
            accessKeyId: z.string().min(1).optional(),
            secretAccessKey: z.string().min(1).optional(),
            sessionToken: z.string().min(1).optional(),
            forcePathStyle: z.boolean().optional(),
            multipartThresholdBytes: z.number().int().positive().optional(),
            partSizeBytes: z.number().int().positive().optional(),
            signedUrlTtlSeconds: z
              .number()
              .int()
              .positive()
              .max(60 * 60 * 24)
              .optional(),
            uploadGrantTtlSeconds: z
              .number()
              .int()
              .positive()
              .max(60 * 60 * 24)
              .optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    processing: z
      .object({
        mode: z.enum(['worker', 'distributed', 'sync']).optional(),
        spawn: z.enum(['on-demand', 'never']).optional(),
        concurrency: z.number().int().min(1).max(32).optional(),
        tempDir: z.string().min(1).optional(),
        tempMaxBytes: z.number().int().positive().optional(),
        shutdownGraceMs: z.number().int().min(0).max(120_000).optional(),
        ffmpegPath: z.string().min(1).optional(),
        ffprobePath: z.string().min(1).optional(),
        videoMaxDurationSeconds: z.number().int().positive().optional(),
        videoMaxOutputHeight: z.number().int().min(16).max(4320).optional(),
        imageMaxPixels: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    upload: z
      .object({
        chunkBytes: z
          .number()
          .int()
          .min(64 * 1024)
          .max(5 * 1024 * 1024 * 1024)
          .optional(),
        partConcurrency: z.number().int().min(1).max(16).optional(),
        fileConcurrency: z.number().int().min(1).max(16).optional(),
        retryMaxAttempts: z.number().int().min(1).max(10).optional(),
        ttlSeconds: z
          .number()
          .int()
          .min(60)
          .max(60 * 60 * 24 * 7)
          .optional(),
      })
      .strict()
      .optional(),
    delivery: z
      .object({
        urlTtlSeconds: z.number().int().min(30).max(86_400).optional(),
        accessLoggingEnabled: z.boolean().optional(),
        cacheEnabled: z.boolean().optional(),
        cacheTtlSeconds: z.number().int().min(30).max(86_400).optional(),
      })
      .strict()
      .optional(),
    retention: z
      .object({
        enabled: z.boolean().optional(),
        maxAgeDays: z.number().int().positive().nullable().optional(),
        unusedAfterDays: z.number().int().positive().nullable().optional(),
        inactivityEvidence: z
          .enum(['application-touch', 'url-issued', 'proxy-access'])
          .optional(),
        gracePeriodDays: z.number().int().min(0).max(3650).optional(),
        keepOriginal: z.boolean().optional(),
        cleanupIntervalMinutes: z.number().int().min(1).max(10_080).optional(),
      })
      .strict()
      .optional(),
    trash: z
      .object({
        enabled: z.boolean().optional(),
        retentionDays: z.number().int().min(1).max(3650).optional(),
      })
      .strict()
      .optional(),
    dedup: z
      .object({
        mode: z.enum(['off', 'share', 'return-existing']).optional(),
        scope: z.enum(['owner', 'tenant']).optional(),
        instantUpload: z.boolean().optional(),
        discloseToUploader: z.boolean().optional(),
        reuseDescriptions: z.boolean().optional(),
      })
      .strict()
      .optional(),
    bulk: z
      .object({
        /** Max items for synchronous bulk execution. Default 100, max 500. */
        maxSyncItems: z.number().int().min(1).max(500).optional(),
        /** Max selection size; larger requests are refused. Default 10000. */
        maxItems: z.number().int().min(1).max(100_000).optional(),
        /** Concurrent per-item work in bulk engine. Default 8. */
        concurrency: z.number().int().min(1).max(64).optional(),
      })
      .strict()
      .optional(),
    archive: z
      .object({
        maxFiles: z.number().int().min(1).max(10_000).optional(),
        maxBytes: z.number().int().min(1).optional(),
        maxConcurrentPerTenant: z.number().int().min(1).max(32).optional(),
        urlTtlSeconds: z.number().int().min(30).max(86_400).optional(),
        preparedTtlHours: z.number().int().min(1).max(168).optional(),
      })
      .strict()
      .optional(),
    placeholders: z
      .object({
        enabled: z.boolean().optional(),
        formats: z
          .array(z.enum(['thumbhash', 'blurhash']))
          .max(2)
          .optional(),
        dominantColor: z.boolean().optional(),
        palette: z.boolean().optional(),
        pdf: z.enum(['off', 'existing', 'render']).optional(),
        inlineMaxBytes: z.number().int().min(0).optional(),
      })
      .strict()
      .optional(),
    smartCrop: z
      .object({
        enabled: z.boolean().optional(),
        ratioSet: smartCropRatioSet.optional(),
        minTrim: z.number().min(0).max(0.6).optional(),
        /**
         * Comma-separated detector tokens. A host function is not parsed here:
         * `resolveConfig` copies it onto `ResolvedConfig` and leaves this a string.
         * The env var stays a string. The JSON schema stays a string.
         */
        detector: z.string().optional(),
        versions: z.record(z.string(), z.array(z.string())).optional(),
        useDescriptions: z.boolean().optional(),
      })
      .strict()
      .optional(),
    usage: z
      .object({
        /** Redis TTL for GET /usage. Default 30. `0` disables the cache. */
        cacheTtlSeconds: z.number().int().min(0).max(86_400).optional(),
      })
      .strict()
      .optional(),
    jobs: z
      .object({
        /** Days to keep finished job rows. Default 30. */
        historyDays: z.number().int().min(1).max(3650).optional(),
        /** Days before failed BullMQ jobs are removed. Default 7. DB keeps history. */
        failedRetentionDays: z.number().int().min(1).max(3650).optional(),
      })
      .strict()
      .optional(),
    events: z
      .object({
        /** Days to keep event-log rows. Default 7. */
        retentionDays: z.number().int().min(1).max(3650).optional(),
        /** Upper bound for GET /events long polling. Default 30. */
        maxWaitSeconds: z.number().int().min(0).max(120).optional(),
      })
      .strict()
      .optional(),
    descriptions: z
      .object({
        enabled: z.boolean().optional(),
        apiKey: z.string().min(1).optional(),
        model: z.string().min(1).optional(),
        videoHeight: z.number().int().min(144).max(2160).optional(),
        retryDelayMs: z.number().int().min(0).max(60_000).optional(),
        fetchImpl: z
          .custom<typeof fetch>(
            (value) => value === undefined || typeof value === 'function',
          )
          .optional(),
      })
      .strict()
      .optional(),
    search: z
      .object({
        embeddingModel: z.string().min(1).optional(),
        embeddingDimensions: z.number().int().min(128).max(3072).optional(),
        minScore: z.number().min(0).max(1).optional(),
        maxResults: z.number().int().min(1).max(1000).optional(),
      })
      .strict()
      .optional(),
    /** @experimental HLS output (ADR 0030). Not covered by the 1.x semver promise. */
    hls: z
      .object({
        defaultRenditions: z
          .array(
            z
              .number()
              .int()
              .min(144)
              .max(2160)
              .refine((value) => value % 2 === 0, {
                message: 'HLS renditions must be even numbers.',
              }),
          )
          .min(1)
          .max(6)
          .refine((values) => new Set(values).size === values.length, {
            message: 'HLS renditions must be unique.',
          })
          .optional(),
        segmentSeconds: z.number().int().min(2).max(10).optional(),
        segmentDelivery: z.enum(['redirect', 'proxy']).optional(),
        urlTtlSeconds: z.number().int().min(60).max(86_400).optional(),
        segmentUrlTtlSeconds: z.number().int().min(30).max(3600).optional(),
        bitrates: z
          .record(
            z.string().regex(/^\d{3,4}$/),
            z.number().int().min(100_000).max(50_000_000),
          )
          .optional(),
      })
      .strict()
      .optional(),
    /**
     * @experimental OpenTelemetry traces and metrics (ADR 0037). Uses the host's
     * providers when `@opentelemetry/api` is installed; a no-op otherwise. Not
     * covered by the 1.x semver promise.
     */
    telemetry: z
      .object({
        enabled: z.boolean().optional(),
        tracerProvider: z
          .custom<TelemetryTracerProvider>(
            (value) =>
              value === undefined ||
              (typeof value === 'object' &&
                value !== null &&
                typeof (value as TelemetryTracerProvider).getTracer ===
                  'function'),
          )
          .optional(),
        meterProvider: z
          .custom<TelemetryMeterProvider>(
            (value) =>
              value === undefined ||
              (typeof value === 'object' &&
                value !== null &&
                typeof (value as TelemetryMeterProvider).getMeter ===
                  'function'),
          )
          .optional(),
        recordIds: z.boolean().optional(),
        recordTenant: z.boolean().optional(),
        metricTenantAttribute: z.boolean().optional(),
        segmentSpans: z.boolean().optional(),
        propagateWebhooks: z.boolean().optional(),
        setupModule: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    /**
     * MCP server settings (ADR 0038): the stdio identity (`tenant`,
     * `principal`, `owner`), granted scopes, and limits. Read by
     * `filevora mcp` and the MCP HTTP handler only. The identity settings are
     * stable (`mcpServer`); every other `mcp.*` setting is `@experimental`
     * (`mcpDataTools`) and not covered by the 1.x semver promise.
     */
    mcp: z
      .object({
        tenant: mcpIdentifier.optional(),
        principal: mcpIdentifier.optional(),
        owner: mcpIdentifier.optional(),
        scopes: z.array(z.enum(MCP_SCOPES)).optional(),
        maxUrlTtlSeconds: z.number().int().min(30).max(86_400).optional(),
        allowedOrigins: z.array(z.string().min(1)).optional(),
        rateLimitPerMinute: z.number().int().min(1).max(100_000).optional(),
        limitsOnRedisError: z.enum(['allow', 'deny']).optional(),
        uploadRoot: z.string().min(1).optional(),
        maxResults: z.number().int().min(1).max(100).optional(),
        maxConcurrentOperations: z.number().int().min(1).max(20).optional(),
        maxTextBytes: z.number().int().min(1).max(1_048_576).optional(),
        maxUploadBytes: z.number().int().min(1).optional(),
      })
      .strict()
      .optional(),
    diagnostics: z
      .object({
        aiEnabled: z.boolean().optional(),
        aiProvider: z
          .enum(['openai', 'anthropic', 'gemini', 'custom'])
          .optional(),
        aiModel: z.string().min(1).optional(),
        aiMaxCostUsd: z.number().min(0).max(100).optional(),
        aiRedact: z.boolean().optional(),
      })
      .strict()
      .optional(),
    safety: z
      .object({
        exif: z.enum(['gps', 'all', 'none']).optional(),
        typeMaxBytes: z
          .record(z.string(), z.number().int().positive())
          .optional(),
        malwareScan: z.enum(['off', 'clamav']).optional(),
        clamavHost: z.string().min(1).optional(),
        clamavPort: z.number().int().min(1).max(65535).optional(),
        scanner: z
          .custom<MalwareScanner>(
            (value) =>
              !value || typeof (value as MalwareScanner).scan === 'function',
          )
          .optional(),
      })
      .strict()
      .optional(),
    remote: z
      .object({
        maxBytes: z.number().int().positive().optional(),
        connectTimeoutMs: z.number().int().min(100).max(120_000).optional(),
        timeoutMs: z.number().int().min(100).max(3_600_000).optional(),
        maxRedirects: z.number().int().min(0).max(10).optional(),
        allowedPorts: z.array(z.number().int().min(1).max(65535)).optional(),
        allowPrivate: z.boolean().optional(),
        allowHosts: z.array(z.string().min(1)).optional(),
        denyHosts: z.array(z.string().min(1)).optional(),
      })
      .strict()
      .optional(),
    webhooks: z
      .object({
        allowLoopback: z.boolean().optional(),
        url: z.string().url().optional(),
        secret: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    defaults: z
      .object({
        visibility: z.enum(['private', 'public']).optional(),
        preserveOriginal: z.boolean().optional(),
        preset: z.string().min(1).optional(),
        thumbnailWidth: z.union([z.literal(320), z.literal(480)]).optional(),
        maxFileBytes: z.number().int().positive().optional(),
        allowedMimeTypes: z.array(z.string().min(1)).optional(),
        maxFilesPerBatch: z.number().int().min(1).max(100).optional(),
        tenantQuotaBytes: z.number().int().positive().optional(),
        allowPublicFiles: z.boolean().optional(),
        folders: z.boolean().optional(),
      })
      .strict()
      .optional(),
    presets: customPresetsSchema.optional(),
  })
  .strict();

export type FilesOptions = z.input<typeof filesOptionsSchema>;

const envShape = {
  FILEVORA_ENV: z.enum(['development', 'test', 'production']).optional(),
  FILEVORA_RUNTIME: z.enum(['long-running', 'serverless', 'edge']).optional(),
  FILEVORA_SINGLE_HOST_ACK: boolString.optional(),
  FILEVORA_CONFIG_STRICT: boolString.optional(),
  FILEVORA_PUBLIC_BASE_URL: z.string().url().optional(),
  FILEVORA_SIGNING_SECRET: z.string().optional(),
  FILEVORA_DATABASE_URL: z.string().optional(),
  FILEVORA_DATABASE_SCHEMA: z.string().optional(),
  FILEVORA_AUTO_MIGRATE: boolString.optional(),
  REDIS_URL: z.string().min(1).optional(),
  FILEVORA_JOB_MAX_ATTEMPTS: byteString.optional(),
  FILEVORA_JOB_LEASE_SECONDS: byteString.optional(),
  FILEVORA_JOB_TIMEOUT_SECONDS: byteString.optional(),
  FILEVORA_JOB_BACKOFF_BASE_MS: byteString.optional(),
  FILEVORA_S3_ENDPOINT: z.string().url().optional(),
  FILEVORA_S3_REGION: z.string().optional(),
  FILEVORA_S3_BUCKET: z.string().optional(),
  FILEVORA_S3_ACCESS_KEY_ID: z.string().optional(),
  FILEVORA_S3_SECRET_ACCESS_KEY: z.string().optional(),
  FILEVORA_S3_SESSION_TOKEN: z.string().optional(),
  FILEVORA_S3_FORCE_PATH_STYLE: boolString.optional(),
  FILEVORA_S3_MULTIPART_THRESHOLD_BYTES: byteString.optional(),
  FILEVORA_S3_PART_SIZE_BYTES: byteString.optional(),
  FILEVORA_S3_SIGNED_URL_TTL_SECONDS: byteString.optional(),
  FILEVORA_S3_UPLOAD_GRANT_TTL_SECONDS: byteString.optional(),
  FILEVORA_PROCESSING_MODE: z
    .enum(['worker', 'distributed', 'sync'])
    .optional(),
  FILEVORA_WORKER_AUTOSPAWN: boolString.optional(),
  FILEVORA_WORKER_CONCURRENCY: byteString.optional(),
  FILEVORA_WORKER_TEMP_DIR: z.string().optional(),
  FILEVORA_WORKER_TEMP_MAX_BYTES: byteString.optional(),
  FILEVORA_WORKER_SHUTDOWN_GRACE_MS: byteString.optional(),
  FILEVORA_FFMPEG_PATH: z.string().optional(),
  FILEVORA_FFPROBE_PATH: z.string().optional(),
  FILEVORA_VIDEO_MAX_DURATION_SECONDS: byteString.optional(),
  FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT: byteString.optional(),
  FILEVORA_IMAGE_MAX_PIXELS: byteString.optional(),
  FILEVORA_UPLOAD_CHUNK_BYTES: byteString.optional(),
  FILEVORA_UPLOAD_TTL_SECONDS: byteString.optional(),
  FILEVORA_DELIVERY_URL_TTL_SECONDS: byteString.optional(),
  FILEVORA_ACCESS_LOGGING_ENABLED: boolString.optional(),
  FILEVORA_DELIVERY_URL_CACHE_ENABLED: boolString.optional(),
  FILEVORA_DELIVERY_URL_CACHE_TTL_SECONDS: byteString.optional(),
  FILEVORA_RETENTION_ENABLED: boolString.optional(),
  FILEVORA_RETENTION_MAX_AGE_DAYS: byteString.optional(),
  FILEVORA_UNUSED_RETENTION_DAYS: byteString.optional(),
  FILEVORA_INACTIVITY_EVIDENCE: z
    .enum(['application-touch', 'url-issued', 'proxy-access'])
    .optional(),
  FILEVORA_RETENTION_GRACE_DAYS: byteString.optional(),
  FILEVORA_CLEANUP_INTERVAL_MINUTES: byteString.optional(),
  FILEVORA_TRASH_ENABLED: boolString.optional(),
  FILEVORA_TRASH_RETENTION_DAYS: byteString.optional(),
  FILEVORA_DEDUP_MODE: z.enum(['off', 'share', 'return-existing']).optional(),
  FILEVORA_DEDUP_SCOPE: z.enum(['owner', 'tenant']).optional(),
  FILEVORA_DEDUP_INSTANT_UPLOAD: boolString.optional(),
  FILEVORA_DEDUP_DISCLOSE: boolString.optional(),
  FILEVORA_DEDUP_REUSE_DESCRIPTIONS: boolString.optional(),
  FILEVORA_BULK_MAX_SYNC_ITEMS: byteString.optional(),
  FILEVORA_BULK_MAX_ITEMS: byteString.optional(),
  FILEVORA_BULK_CONCURRENCY: byteString.optional(),
  FILEVORA_ARCHIVE_MAX_FILES: byteString.optional(),
  FILEVORA_ARCHIVE_MAX_BYTES: byteString.optional(),
  FILEVORA_ARCHIVE_MAX_CONCURRENT: byteString.optional(),
  FILEVORA_ARCHIVE_URL_TTL_SECONDS: byteString.optional(),
  FILEVORA_ARCHIVE_PREPARED_TTL_HOURS: byteString.optional(),
  FILEVORA_PLACEHOLDERS_ENABLED: boolString.optional(),
  FILEVORA_PLACEHOLDER_FORMATS: z.string().optional(),
  FILEVORA_PLACEHOLDER_DOMINANT_COLOR: boolString.optional(),
  FILEVORA_PLACEHOLDER_PALETTE: boolString.optional(),
  FILEVORA_PLACEHOLDER_PDF: z.enum(['off', 'existing', 'render']).optional(),
  FILEVORA_PLACEHOLDER_INLINE_MAX_BYTES: byteString.optional(),
  FILEVORA_SMART_CROP_ENABLED: boolString.optional(),
  FILEVORA_SMART_CROP_RATIO_SET: smartCropRatioSet.optional(),
  FILEVORA_SMART_CROP_MIN_TRIM: fractionString.optional(),
  FILEVORA_SMART_CROP_DETECTOR: z.string().optional(),
  FILEVORA_SMART_CROP_VERSIONS: z.string().optional(),
  FILEVORA_SMART_CROP_USE_DESCRIPTIONS: boolString.optional(),
  FILEVORA_USAGE_CACHE_TTL_SECONDS: byteString.optional(),
  FILEVORA_JOB_HISTORY_DAYS: byteString.optional(),
  FILEVORA_JOB_FAILED_RETENTION_DAYS: byteString.optional(),
  FILEVORA_EVENTS_RETENTION_DAYS: byteString.optional(),
  FILEVORA_EVENTS_MAX_WAIT_SECONDS: byteString.optional(),
  FILEVORA_DESCRIBE_FILES: boolString.optional(),
  FILEVORA_GEMINI_API_KEY: z.string().optional(),
  FILEVORA_GEMINI_MODEL: z.string().optional(),
  FILEVORA_DESCRIBE_VIDEO_HEIGHT: byteString.optional(),
  FILEVORA_EMBEDDING_MODEL: z.string().optional(),
  FILEVORA_EMBEDDING_DIMENSIONS: byteString.optional(),
  FILEVORA_SEMANTIC_SEARCH_MIN_SCORE: fractionString.optional(),
  FILEVORA_SEMANTIC_SEARCH_MAX_RESULTS: byteString.optional(),
  FILEVORA_HLS_RENDITIONS: z.string().optional(),
  FILEVORA_HLS_SEGMENT_SECONDS: byteString.optional(),
  FILEVORA_HLS_SEGMENT_DELIVERY: z.enum(['redirect', 'proxy']).optional(),
  FILEVORA_HLS_URL_TTL_SECONDS: byteString.optional(),
  FILEVORA_HLS_SEGMENT_URL_TTL_SECONDS: byteString.optional(),
  FILEVORA_HLS_BITRATES: z.string().optional(),
  FILEVORA_OTEL_ENABLED: boolString.optional(),
  FILEVORA_OTEL_RECORD_IDS: boolString.optional(),
  FILEVORA_OTEL_RECORD_TENANT: boolString.optional(),
  FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE: boolString.optional(),
  FILEVORA_OTEL_SEGMENT_SPANS: boolString.optional(),
  FILEVORA_OTEL_PROPAGATE_WEBHOOKS: boolString.optional(),
  FILEVORA_TELEMETRY_SETUP: z.string().min(1).optional(),
  FILEVORA_MCP_TENANT: z.string().min(1).optional(),
  FILEVORA_MCP_PRINCIPAL: z.string().min(1).optional(),
  FILEVORA_MCP_OWNER: z.string().min(1).optional(),
  FILEVORA_MCP_SCOPES: z.string().optional(),
  FILEVORA_MCP_MAX_URL_TTL_SECONDS: byteString.optional(),
  FILEVORA_MCP_ALLOWED_ORIGINS: z.string().optional(),
  FILEVORA_MCP_RATE_LIMIT_PER_MINUTE: byteString.optional(),
  FILEVORA_MCP_LIMITS_ON_REDIS_ERROR: z.enum(['allow', 'deny']).optional(),
  FILEVORA_MCP_UPLOAD_ROOT: z.string().min(1).optional(),
  FILEVORA_MCP_MAX_RESULTS: byteString.optional(),
  FILEVORA_MCP_MAX_CONCURRENT_OPERATIONS: byteString.optional(),
  FILEVORA_MCP_MAX_TEXT_BYTES: byteString.optional(),
  FILEVORA_MCP_MAX_UPLOAD_BYTES: byteString.optional(),
  FILEVORA_DIAGNOSTICS_AI_ENABLED: boolString.optional(),
  FILEVORA_DIAGNOSTICS_AI_PROVIDER: z
    .enum(['openai', 'anthropic', 'gemini', 'custom'])
    .optional(),
  FILEVORA_DIAGNOSTICS_AI_MODEL: z.string().optional(),
  FILEVORA_DIAGNOSTICS_AI_MAX_COST_USD: z.string().optional(),
  FILEVORA_DIAGNOSTICS_AI_REDACT: boolString.optional(),
  FILEVORA_EXIF_STRIP: z.enum(['gps', 'all', 'none']).optional(),
  FILEVORA_TYPE_MAX_BYTES: z.string().optional(),
  FILEVORA_MALWARE_SCAN: z.enum(['off', 'clamav']).optional(),
  FILEVORA_CLAMAV_HOST: z.string().optional(),
  FILEVORA_CLAMAV_PORT: byteString.optional(),
  FILEVORA_REMOTE_MAX_BYTES: byteString.optional(),
  FILEVORA_REMOTE_CONNECT_TIMEOUT_MS: byteString.optional(),
  FILEVORA_REMOTE_TIMEOUT_MS: byteString.optional(),
  FILEVORA_REMOTE_MAX_REDIRECTS: byteString.optional(),
  FILEVORA_REMOTE_ALLOWED_PORTS: z.string().optional(),
  FILEVORA_REMOTE_ALLOW_PRIVATE: boolString.optional(),
  FILEVORA_REMOTE_HOST_ALLOW: z.string().optional(),
  FILEVORA_REMOTE_HOST_DENY: z.string().optional(),
  FILEVORA_WEBHOOKS_ALLOW_LOOPBACK: boolString.optional(),
  FILEVORA_WEBHOOK_URL: z.string().url().optional(),
  FILEVORA_WEBHOOK_SECRET: z.string().min(1).optional(),
  FILEVORA_DEFAULT_VISIBILITY: z.enum(['private', 'public']).optional(),
  FILEVORA_KEEP_ORIGINAL: boolString.optional(),
  FILEVORA_DEFAULT_PRESET: z.string().optional(),
  FILEVORA_THUMBNAIL_WIDTH: z.enum(['320', '480']).optional(),
  FILEVORA_MAX_FILE_BYTES: byteString.optional(),
  FILEVORA_ALLOWED_MIME_TYPES: z.string().optional(),
  FILEVORA_MAX_FILES_PER_BATCH: byteString.optional(),
  FILEVORA_TENANT_QUOTA_BYTES: byteString.optional(),
  FILEVORA_ALLOW_PUBLIC_FILES: boolString.optional(),
  FILEVORA_FOLDERS: boolString.optional(),
  FILEVORA_PRESETS: z.string().optional(),
};

export const envSchema = z.object(envShape).strip();

export type EnvVarKey = keyof typeof envShape;

/** 1:1 mapping from every environment variable to its FilesOptions path and documented default. */
export const ENV_OPTION_MAP: Record<
  EnvVarKey,
  {
    option: string;
    default: string | number | boolean | null;
    experimental?: boolean;
  }
> = {
  FILEVORA_ENV: { option: 'env', default: 'development' },
  FILEVORA_RUNTIME: { option: 'runtime', default: 'long-running' },
  FILEVORA_SINGLE_HOST_ACK: {
    option: 'singleHostAcknowledged',
    default: false,
  },
  FILEVORA_CONFIG_STRICT: { option: 'strict', default: true },
  FILEVORA_PUBLIC_BASE_URL: { option: 'publicBaseUrl', default: null },
  FILEVORA_SIGNING_SECRET: { option: 'signingSecrets', default: null },
  FILEVORA_DATABASE_URL: { option: 'database.url', default: null },
  FILEVORA_DATABASE_SCHEMA: { option: 'database.schema', default: 'filevora' },
  FILEVORA_AUTO_MIGRATE: { option: 'database.autoMigrate', default: true },
  REDIS_URL: { option: 'queue.redisUrl', default: null },
  FILEVORA_JOB_MAX_ATTEMPTS: { option: 'queue.maxAttempts', default: 5 },
  FILEVORA_JOB_LEASE_SECONDS: { option: 'queue.leaseSeconds', default: 120 },
  FILEVORA_JOB_TIMEOUT_SECONDS: {
    option: 'queue.timeoutSeconds',
    default: 3600,
  },
  FILEVORA_JOB_BACKOFF_BASE_MS: {
    option: 'queue.backoffBaseMs',
    default: 1000,
  },
  FILEVORA_S3_ENDPOINT: { option: 'storage.s3.endpoint', default: null },
  FILEVORA_S3_REGION: { option: 'storage.s3.region', default: 'us-east-1' },
  FILEVORA_S3_BUCKET: { option: 'storage.s3.bucket', default: null },
  FILEVORA_S3_ACCESS_KEY_ID: {
    option: 'storage.s3.accessKeyId',
    default: null,
  },
  FILEVORA_S3_SECRET_ACCESS_KEY: {
    option: 'storage.s3.secretAccessKey',
    default: null,
  },
  FILEVORA_S3_SESSION_TOKEN: {
    option: 'storage.s3.sessionToken',
    default: null,
  },
  FILEVORA_S3_FORCE_PATH_STYLE: {
    option: 'storage.s3.forcePathStyle',
    default: false,
  },
  FILEVORA_S3_MULTIPART_THRESHOLD_BYTES: {
    option: 'storage.s3.multipartThresholdBytes',
    default: 16_777_216,
  },
  FILEVORA_S3_PART_SIZE_BYTES: {
    option: 'storage.s3.partSizeBytes',
    default: 8_388_608,
  },
  FILEVORA_S3_SIGNED_URL_TTL_SECONDS: {
    option: 'storage.s3.signedUrlTtlSeconds',
    default: 900,
  },
  FILEVORA_S3_UPLOAD_GRANT_TTL_SECONDS: {
    option: 'storage.s3.uploadGrantTtlSeconds',
    default: 900,
  },
  FILEVORA_PROCESSING_MODE: { option: 'processing.mode', default: 'worker' },
  FILEVORA_WORKER_AUTOSPAWN: { option: 'processing.spawn', default: true },
  FILEVORA_WORKER_CONCURRENCY: { option: 'processing.concurrency', default: 2 },
  FILEVORA_WORKER_TEMP_DIR: { option: 'processing.tempDir', default: null },
  FILEVORA_WORKER_TEMP_MAX_BYTES: {
    option: 'processing.tempMaxBytes',
    default: 2_147_483_648,
  },
  FILEVORA_WORKER_SHUTDOWN_GRACE_MS: {
    option: 'processing.shutdownGraceMs',
    default: 15_000,
  },
  FILEVORA_FFMPEG_PATH: { option: 'processing.ffmpegPath', default: 'ffmpeg' },
  FILEVORA_FFPROBE_PATH: {
    option: 'processing.ffprobePath',
    default: 'ffprobe',
  },
  FILEVORA_VIDEO_MAX_DURATION_SECONDS: {
    option: 'processing.videoMaxDurationSeconds',
    default: 600,
  },
  FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT: {
    option: 'processing.videoMaxOutputHeight',
    default: 1080,
  },
  FILEVORA_IMAGE_MAX_PIXELS: {
    option: 'processing.imageMaxPixels',
    default: 40_000_000,
  },
  FILEVORA_UPLOAD_CHUNK_BYTES: {
    option: 'upload.chunkBytes',
    default: 8_388_608,
  },
  FILEVORA_UPLOAD_TTL_SECONDS: {
    option: 'upload.ttlSeconds',
    default: 86_400,
  },
  FILEVORA_DELIVERY_URL_TTL_SECONDS: {
    option: 'delivery.urlTtlSeconds',
    default: 900,
  },
  FILEVORA_ACCESS_LOGGING_ENABLED: {
    option: 'delivery.accessLoggingEnabled',
    default: false,
  },
  FILEVORA_DELIVERY_URL_CACHE_ENABLED: {
    option: 'delivery.cacheEnabled',
    default: true,
  },
  FILEVORA_DELIVERY_URL_CACHE_TTL_SECONDS: {
    option: 'delivery.cacheTtlSeconds',
    default: 300,
  },
  FILEVORA_RETENTION_ENABLED: { option: 'retention.enabled', default: false },
  FILEVORA_RETENTION_MAX_AGE_DAYS: {
    option: 'retention.maxAgeDays',
    default: null,
  },
  FILEVORA_UNUSED_RETENTION_DAYS: {
    option: 'retention.unusedAfterDays',
    default: null,
  },
  FILEVORA_INACTIVITY_EVIDENCE: {
    option: 'retention.inactivityEvidence',
    default: 'application-touch',
  },
  FILEVORA_RETENTION_GRACE_DAYS: {
    option: 'retention.gracePeriodDays',
    default: 7,
  },
  FILEVORA_CLEANUP_INTERVAL_MINUTES: {
    option: 'retention.cleanupIntervalMinutes',
    default: 60,
  },
  FILEVORA_TRASH_ENABLED: { option: 'trash.enabled', default: false },
  FILEVORA_TRASH_RETENTION_DAYS: {
    option: 'trash.retentionDays',
    default: 30,
  },
  FILEVORA_DEDUP_MODE: { option: 'dedup.mode', default: 'off' },
  FILEVORA_DEDUP_SCOPE: { option: 'dedup.scope', default: 'owner' },
  FILEVORA_DEDUP_INSTANT_UPLOAD: {
    option: 'dedup.instantUpload',
    default: false,
  },
  FILEVORA_DEDUP_DISCLOSE: {
    option: 'dedup.discloseToUploader',
    default: false,
  },
  FILEVORA_DEDUP_REUSE_DESCRIPTIONS: {
    option: 'dedup.reuseDescriptions',
    default: true,
  },
  FILEVORA_BULK_MAX_SYNC_ITEMS: {
    option: 'bulk.maxSyncItems',
    default: 100,
  },
  FILEVORA_BULK_MAX_ITEMS: {
    option: 'bulk.maxItems',
    default: 10_000,
  },
  FILEVORA_BULK_CONCURRENCY: {
    option: 'bulk.concurrency',
    default: 8,
  },
  FILEVORA_ARCHIVE_MAX_FILES: {
    option: 'archive.maxFiles',
    default: 1000,
  },
  FILEVORA_ARCHIVE_MAX_BYTES: {
    option: 'archive.maxBytes',
    default: 10_737_418_240,
  },
  FILEVORA_ARCHIVE_MAX_CONCURRENT: {
    option: 'archive.maxConcurrentPerTenant',
    default: 2,
  },
  FILEVORA_ARCHIVE_URL_TTL_SECONDS: {
    option: 'archive.urlTtlSeconds',
    default: 900,
  },
  FILEVORA_ARCHIVE_PREPARED_TTL_HOURS: {
    option: 'archive.preparedTtlHours',
    default: 24,
  },
  FILEVORA_PLACEHOLDERS_ENABLED: {
    option: 'placeholders.enabled',
    default: true,
  },
  FILEVORA_PLACEHOLDER_FORMATS: {
    option: 'placeholders.formats',
    default: 'thumbhash',
  },
  FILEVORA_PLACEHOLDER_DOMINANT_COLOR: {
    option: 'placeholders.dominantColor',
    default: true,
  },
  FILEVORA_PLACEHOLDER_PALETTE: {
    option: 'placeholders.palette',
    default: false,
  },
  FILEVORA_PLACEHOLDER_PDF: {
    option: 'placeholders.pdf',
    default: 'existing',
  },
  FILEVORA_PLACEHOLDER_INLINE_MAX_BYTES: {
    option: 'placeholders.inlineMaxBytes',
    default: 5_242_880,
  },
  FILEVORA_SMART_CROP_ENABLED: {
    option: 'smartCrop.enabled',
    default: false,
  },
  FILEVORA_SMART_CROP_RATIO_SET: {
    option: 'smartCrop.ratioSet',
    default: '16:9',
  },
  FILEVORA_SMART_CROP_MIN_TRIM: {
    option: 'smartCrop.minTrim',
    default: 0.25,
  },
  FILEVORA_SMART_CROP_DETECTOR: {
    option: 'smartCrop.detector',
    default: 'smartcrop,attention',
  },
  FILEVORA_SMART_CROP_VERSIONS: {
    option: 'smartCrop.versions',
    default: 'media-library=HD,SD;web-optimized=hd,thumbnail',
  },
  FILEVORA_SMART_CROP_USE_DESCRIPTIONS: {
    option: 'smartCrop.useDescriptions',
    default: false,
  },
  FILEVORA_USAGE_CACHE_TTL_SECONDS: {
    option: 'usage.cacheTtlSeconds',
    default: 30,
  },
  FILEVORA_JOB_HISTORY_DAYS: {
    option: 'jobs.historyDays',
    default: 30,
  },
  FILEVORA_JOB_FAILED_RETENTION_DAYS: {
    option: 'jobs.failedRetentionDays',
    default: 7,
  },
  FILEVORA_EVENTS_RETENTION_DAYS: {
    option: 'events.retentionDays',
    default: 7,
  },
  FILEVORA_EVENTS_MAX_WAIT_SECONDS: {
    option: 'events.maxWaitSeconds',
    default: 30,
  },
  FILEVORA_DESCRIBE_FILES: { option: 'descriptions.enabled', default: false },
  FILEVORA_GEMINI_API_KEY: { option: 'descriptions.apiKey', default: null },
  FILEVORA_GEMINI_MODEL: {
    option: 'descriptions.model',
    default: 'gemini-3.5-flash-lite',
  },
  FILEVORA_DESCRIBE_VIDEO_HEIGHT: {
    option: 'descriptions.videoHeight',
    default: 720,
  },
  FILEVORA_EMBEDDING_MODEL: {
    option: 'search.embeddingModel',
    default: 'gemini-embedding-2',
    experimental: true,
  },
  FILEVORA_EMBEDDING_DIMENSIONS: {
    option: 'search.embeddingDimensions',
    default: 768,
    experimental: true,
  },
  FILEVORA_SEMANTIC_SEARCH_MIN_SCORE: {
    option: 'search.minScore',
    default: 0.65,
    experimental: true,
  },
  FILEVORA_SEMANTIC_SEARCH_MAX_RESULTS: {
    option: 'search.maxResults',
    default: 100,
    experimental: true,
  },
  FILEVORA_HLS_RENDITIONS: {
    option: 'hls.defaultRenditions',
    default: '360,480,720,1080',
    experimental: true,
  },
  FILEVORA_HLS_SEGMENT_SECONDS: {
    option: 'hls.segmentSeconds',
    default: 6,
    experimental: true,
  },
  FILEVORA_HLS_SEGMENT_DELIVERY: {
    option: 'hls.segmentDelivery',
    default: 'redirect',
    experimental: true,
  },
  FILEVORA_HLS_URL_TTL_SECONDS: {
    option: 'hls.urlTtlSeconds',
    default: 14_400,
    experimental: true,
  },
  FILEVORA_HLS_SEGMENT_URL_TTL_SECONDS: {
    option: 'hls.segmentUrlTtlSeconds',
    default: 300,
    experimental: true,
  },
  FILEVORA_HLS_BITRATES: {
    option: 'hls.bitrates',
    default: 'built-in',
    experimental: true,
  },
  FILEVORA_OTEL_ENABLED: {
    option: 'telemetry.enabled',
    default: true,
    experimental: true,
  },
  FILEVORA_OTEL_RECORD_IDS: {
    option: 'telemetry.recordIds',
    default: true,
    experimental: true,
  },
  FILEVORA_OTEL_RECORD_TENANT: {
    option: 'telemetry.recordTenant',
    default: false,
    experimental: true,
  },
  FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE: {
    option: 'telemetry.metricTenantAttribute',
    default: false,
    experimental: true,
  },
  FILEVORA_OTEL_SEGMENT_SPANS: {
    option: 'telemetry.segmentSpans',
    default: false,
    experimental: true,
  },
  FILEVORA_OTEL_PROPAGATE_WEBHOOKS: {
    option: 'telemetry.propagateWebhooks',
    default: false,
    experimental: true,
  },
  FILEVORA_TELEMETRY_SETUP: {
    option: 'telemetry.setupModule',
    default: null,
    experimental: true,
  },
  // The stdio identity variables are stable (`mcpServer`, ADR 0038 D20): they
  // are how the stable identity rule is configured. Every other
  // FILEVORA_MCP_* variable is experimental (`mcpDataTools`).
  FILEVORA_MCP_TENANT: {
    option: 'mcp.tenant',
    default: null,
  },
  FILEVORA_MCP_PRINCIPAL: {
    option: 'mcp.principal',
    default: 'mcp',
  },
  FILEVORA_MCP_OWNER: {
    option: 'mcp.owner',
    default: null,
  },
  FILEVORA_MCP_SCOPES: {
    option: 'mcp.scopes',
    default: 'read',
    experimental: true,
  },
  FILEVORA_MCP_MAX_URL_TTL_SECONDS: {
    option: 'mcp.maxUrlTtlSeconds',
    default: 900,
    experimental: true,
  },
  FILEVORA_MCP_ALLOWED_ORIGINS: {
    option: 'mcp.allowedOrigins',
    default: null,
    experimental: true,
  },
  FILEVORA_MCP_RATE_LIMIT_PER_MINUTE: {
    option: 'mcp.rateLimitPerMinute',
    default: 120,
    experimental: true,
  },
  FILEVORA_MCP_LIMITS_ON_REDIS_ERROR: {
    option: 'mcp.limitsOnRedisError',
    default: 'allow',
    experimental: true,
  },
  FILEVORA_MCP_UPLOAD_ROOT: {
    option: 'mcp.uploadRoot',
    default: null,
    experimental: true,
  },
  FILEVORA_MCP_MAX_RESULTS: {
    option: 'mcp.maxResults',
    default: 50,
    experimental: true,
  },
  FILEVORA_MCP_MAX_CONCURRENT_OPERATIONS: {
    option: 'mcp.maxConcurrentOperations',
    default: 2,
    experimental: true,
  },
  FILEVORA_MCP_MAX_TEXT_BYTES: {
    option: 'mcp.maxTextBytes',
    default: 65_536,
    experimental: true,
  },
  FILEVORA_MCP_MAX_UPLOAD_BYTES: {
    option: 'mcp.maxUploadBytes',
    default: 104_857_600,
    experimental: true,
  },
  FILEVORA_DIAGNOSTICS_AI_ENABLED: {
    option: 'diagnostics.aiEnabled',
    default: false,
    experimental: true,
  },
  FILEVORA_DIAGNOSTICS_AI_PROVIDER: {
    option: 'diagnostics.aiProvider',
    default: null,
    experimental: true,
  },
  FILEVORA_DIAGNOSTICS_AI_MODEL: {
    option: 'diagnostics.aiModel',
    default: null,
    experimental: true,
  },
  FILEVORA_DIAGNOSTICS_AI_MAX_COST_USD: {
    option: 'diagnostics.aiMaxCostUsd',
    default: 0,
    experimental: true,
  },
  FILEVORA_DIAGNOSTICS_AI_REDACT: {
    option: 'diagnostics.aiRedact',
    default: true,
    experimental: true,
  },
  FILEVORA_EXIF_STRIP: { option: 'safety.exif', default: 'gps' },
  FILEVORA_TYPE_MAX_BYTES: { option: 'safety.typeMaxBytes', default: null },
  FILEVORA_MALWARE_SCAN: { option: 'safety.malwareScan', default: 'off' },
  FILEVORA_CLAMAV_HOST: { option: 'safety.clamavHost', default: '127.0.0.1' },
  FILEVORA_CLAMAV_PORT: { option: 'safety.clamavPort', default: 3310 },
  FILEVORA_REMOTE_MAX_BYTES: {
    option: 'remote.maxBytes',
    default: 104_857_600,
  },
  FILEVORA_REMOTE_CONNECT_TIMEOUT_MS: {
    option: 'remote.connectTimeoutMs',
    default: 10_000,
  },
  FILEVORA_REMOTE_TIMEOUT_MS: { option: 'remote.timeoutMs', default: 120_000 },
  FILEVORA_REMOTE_MAX_REDIRECTS: { option: 'remote.maxRedirects', default: 3 },
  FILEVORA_REMOTE_ALLOWED_PORTS: {
    option: 'remote.allowedPorts',
    default: '80,443',
  },
  FILEVORA_REMOTE_ALLOW_PRIVATE: {
    option: 'remote.allowPrivate',
    default: false,
  },
  FILEVORA_REMOTE_HOST_ALLOW: { option: 'remote.allowHosts', default: null },
  FILEVORA_REMOTE_HOST_DENY: { option: 'remote.denyHosts', default: null },
  FILEVORA_WEBHOOKS_ALLOW_LOOPBACK: {
    option: 'webhooks.allowLoopback',
    default: true,
  },
  FILEVORA_WEBHOOK_URL: { option: 'webhooks.url', default: null },
  FILEVORA_WEBHOOK_SECRET: { option: 'webhooks.secret', default: null },
  FILEVORA_DEFAULT_VISIBILITY: {
    option: 'defaults.visibility',
    default: 'private',
  },
  FILEVORA_KEEP_ORIGINAL: {
    option: 'defaults.preserveOriginal',
    default: true,
  },
  FILEVORA_DEFAULT_PRESET: {
    option: 'defaults.preset',
    default: 'web-optimized',
  },
  FILEVORA_THUMBNAIL_WIDTH: { option: 'defaults.thumbnailWidth', default: 480 },
  FILEVORA_MAX_FILE_BYTES: {
    option: 'defaults.maxFileBytes',
    default: 104_857_600,
  },
  FILEVORA_ALLOWED_MIME_TYPES: {
    option: 'defaults.allowedMimeTypes',
    default: null,
  },
  FILEVORA_MAX_FILES_PER_BATCH: {
    option: 'defaults.maxFilesPerBatch',
    default: 10,
  },
  FILEVORA_TENANT_QUOTA_BYTES: {
    option: 'defaults.tenantQuotaBytes',
    default: null,
  },
  FILEVORA_ALLOW_PUBLIC_FILES: {
    option: 'defaults.allowPublicFiles',
    default: false,
  },
  FILEVORA_FOLDERS: {
    option: 'defaults.folders',
    default: false,
  },
  FILEVORA_PRESETS: { option: 'presets', default: null },
};
