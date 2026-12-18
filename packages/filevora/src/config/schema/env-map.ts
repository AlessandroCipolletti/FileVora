import type { EnvVarKey } from './env.js';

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
