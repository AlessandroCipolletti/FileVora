import { z } from 'zod';
import { customPresetsSchema } from '../../presets/schema.js';
import type { MalwareScanner } from '../../safety/scan.js';
import type {
  TelemetryMeterProvider,
  TelemetryTracerProvider,
} from '../../telemetry/types.js';
import { MCP_SCOPES, mcpIdentifier, smartCropRatioSet } from './primitives.js';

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
