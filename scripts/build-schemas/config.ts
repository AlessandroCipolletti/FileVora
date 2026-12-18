/** An MCP tenant, principal, or owner id: 1 to 256 characters, no control characters. */
function mcpIdentifierSchema(): Record<string, unknown> {
  return {
    type: 'string',
    minLength: 1,
    maxLength: 256,
    pattern: '^[^\\u0000-\\u001f\\u007f]+$',
  };
}

export function buildConfigSchema(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://github.com/AlessandroCipolletti/Filevora/schemas/config.schema.json',
    title: 'Filevora FilesOptions configuration',
    type: 'object',
    additionalProperties: false,
    properties: {
      env: {
        type: 'string',
        enum: ['development', 'test', 'production'],
      },
      runtime: {
        type: 'string',
        enum: ['long-running', 'serverless', 'edge'],
      },
      singleHostAcknowledged: { type: 'boolean' },
      strict: { type: 'boolean' },
      publicBaseUrl: { type: 'string' },
      signingSecret: { type: 'string', minLength: 16 },
      signingSecrets: {
        type: 'array',
        items: { type: 'string', minLength: 16 },
        maxItems: 8,
      },
      database: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', minLength: 1 },
          schema: { type: 'string', minLength: 1 },
          autoMigrate: { type: 'boolean' },
        },
      },
      queue: {
        type: 'object',
        additionalProperties: false,
        properties: {
          redisUrl: { type: 'string', minLength: 1 },
          maxAttempts: { type: 'integer', minimum: 1, maximum: 20 },
          leaseSeconds: { type: 'integer', minimum: 1, maximum: 3600 },
          timeoutSeconds: { type: 'integer', minimum: 1, maximum: 86400 },
          backoffBaseMs: { type: 'integer', minimum: 100, maximum: 60000 },
        },
      },
      storage: {
        type: 'object',
        additionalProperties: false,
        properties: {
          s3: {
            type: 'object',
            additionalProperties: false,
            properties: {
              endpoint: { type: 'string' },
              region: { type: 'string' },
              bucket: { type: 'string', minLength: 1 },
              accessKeyId: { type: 'string' },
              secretAccessKey: { type: 'string' },
              sessionToken: { type: 'string' },
              forcePathStyle: { type: 'boolean' },
              multipartThresholdBytes: { type: 'integer', minimum: 1 },
              partSizeBytes: { type: 'integer', minimum: 1 },
              signedUrlTtlSeconds: {
                type: 'integer',
                minimum: 1,
                maximum: 86400,
              },
              uploadGrantTtlSeconds: {
                type: 'integer',
                minimum: 1,
                maximum: 86400,
              },
            },
          },
        },
      },
      processing: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: {
            type: 'string',
            enum: ['worker', 'distributed', 'sync'],
          },
          spawn: { type: 'string', enum: ['on-demand', 'never'] },
          concurrency: { type: 'integer', minimum: 1, maximum: 32 },
          tempDir: { type: 'string', minLength: 1 },
          tempMaxBytes: { type: 'integer', minimum: 1 },
          shutdownGraceMs: { type: 'integer', minimum: 0, maximum: 120000 },
          ffmpegPath: { type: 'string', minLength: 1 },
          ffprobePath: { type: 'string', minLength: 1 },
          videoMaxDurationSeconds: { type: 'integer', minimum: 1 },
          videoMaxOutputHeight: { type: 'integer', minimum: 16, maximum: 4320 },
          imageMaxPixels: { type: 'integer', minimum: 1 },
        },
      },
      upload: {
        type: 'object',
        additionalProperties: false,
        properties: {
          chunkBytes: { type: 'integer', minimum: 65536 },
          partConcurrency: { type: 'integer', minimum: 1, maximum: 16 },
          fileConcurrency: { type: 'integer', minimum: 1, maximum: 16 },
          retryMaxAttempts: { type: 'integer', minimum: 1, maximum: 10 },
          ttlSeconds: { type: 'integer', minimum: 60, maximum: 604800 },
        },
      },
      delivery: {
        type: 'object',
        additionalProperties: false,
        properties: {
          urlTtlSeconds: { type: 'integer', minimum: 30, maximum: 86400 },
          accessLoggingEnabled: { type: 'boolean' },
          cacheEnabled: { type: 'boolean' },
          cacheTtlSeconds: { type: 'integer', minimum: 30, maximum: 86400 },
        },
      },
      retention: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          maxAgeDays: { type: ['integer', 'null'], minimum: 1 },
          unusedAfterDays: { type: ['integer', 'null'], minimum: 1 },
          inactivityEvidence: {
            type: 'string',
            enum: ['application-touch', 'url-issued', 'proxy-access'],
          },
          gracePeriodDays: { type: 'integer', minimum: 0, maximum: 3650 },
          keepOriginal: { type: 'boolean' },
          cleanupIntervalMinutes: {
            type: 'integer',
            minimum: 1,
            maximum: 10080,
          },
        },
      },
      trash: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          retentionDays: { type: 'integer', minimum: 1, maximum: 3650 },
        },
      },
      dedup: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: {
            type: 'string',
            enum: ['off', 'share', 'return-existing'],
          },
          scope: { type: 'string', enum: ['owner', 'tenant'] },
          instantUpload: { type: 'boolean' },
          discloseToUploader: { type: 'boolean' },
          reuseDescriptions: { type: 'boolean' },
        },
      },
      bulk: {
        type: 'object',
        additionalProperties: false,
        properties: {
          maxSyncItems: { type: 'integer', minimum: 1, maximum: 500 },
          maxItems: { type: 'integer', minimum: 1, maximum: 100000 },
          concurrency: { type: 'integer', minimum: 1, maximum: 64 },
        },
      },
      archive: {
        type: 'object',
        additionalProperties: false,
        properties: {
          maxFiles: { type: 'integer', minimum: 1, maximum: 10000 },
          maxBytes: { type: 'integer', minimum: 1 },
          maxConcurrentPerTenant: { type: 'integer', minimum: 1, maximum: 32 },
          urlTtlSeconds: { type: 'integer', minimum: 30, maximum: 86400 },
          preparedTtlHours: { type: 'integer', minimum: 1, maximum: 168 },
        },
      },
      placeholders: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          formats: {
            type: 'array',
            items: { type: 'string', enum: ['thumbhash', 'blurhash'] },
            maxItems: 2,
            uniqueItems: true,
          },
          dominantColor: { type: 'boolean' },
          palette: { type: 'boolean' },
          pdf: { type: 'string', enum: ['off', 'existing', 'render'] },
          inlineMaxBytes: { type: 'integer', minimum: 0 },
        },
      },
      smartCrop: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          ratioSet: { type: 'string', enum: ['16:9', '4:3'] },
          minTrim: { type: 'number', minimum: 0, maximum: 0.6 },
          detector: { type: 'string' },
          versions: {
            type: 'object',
            additionalProperties: {
              type: 'array',
              items: { type: 'string' },
            },
          },
          useDescriptions: { type: 'boolean' },
        },
      },
      usage: {
        type: 'object',
        additionalProperties: false,
        properties: {
          cacheTtlSeconds: { type: 'integer', minimum: 0, maximum: 86400 },
        },
      },
      jobs: {
        type: 'object',
        additionalProperties: false,
        properties: {
          historyDays: { type: 'integer', minimum: 1, maximum: 3650 },
          failedRetentionDays: { type: 'integer', minimum: 1, maximum: 3650 },
        },
      },
      events: {
        type: 'object',
        additionalProperties: false,
        properties: {
          retentionDays: { type: 'integer', minimum: 1, maximum: 3650 },
          maxWaitSeconds: { type: 'integer', minimum: 0, maximum: 120 },
        },
      },
      descriptions: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          apiKey: { type: 'string', minLength: 1 },
          model: { type: 'string', minLength: 1 },
          videoHeight: { type: 'integer', minimum: 144, maximum: 2160 },
          retryDelayMs: { type: 'integer', minimum: 0, maximum: 60000 },
        },
      },
      search: {
        type: 'object',
        additionalProperties: false,
        properties: {
          embeddingModel: { type: 'string', minLength: 1 },
          embeddingDimensions: { type: 'integer', minimum: 128, maximum: 3072 },
          minScore: { type: 'number', minimum: 0, maximum: 1 },
          maxResults: { type: 'integer', minimum: 1, maximum: 1000 },
        },
      },
      hls: {
        type: 'object',
        additionalProperties: false,
        description:
          'Experimental HLS output (ADR 0030, ADR 0036). Not covered by the 1.x semver promise.',
        properties: {
          defaultRenditions: {
            type: 'array',
            items: {
              type: 'integer',
              minimum: 144,
              maximum: 2160,
              multipleOf: 2,
            },
            minItems: 1,
            maxItems: 6,
            uniqueItems: true,
          },
          segmentSeconds: { type: 'integer', minimum: 2, maximum: 10 },
          segmentDelivery: { type: 'string', enum: ['redirect', 'proxy'] },
          urlTtlSeconds: { type: 'integer', minimum: 60, maximum: 86_400 },
          segmentUrlTtlSeconds: {
            type: 'integer',
            minimum: 30,
            maximum: 3600,
          },
          bitrates: {
            type: 'object',
            propertyNames: { pattern: '^\\d{3,4}$' },
            additionalProperties: {
              type: 'integer',
              minimum: 100_000,
              maximum: 50_000_000,
            },
          },
        },
      },
      telemetry: {
        type: 'object',
        additionalProperties: false,
        description:
          'Experimental OpenTelemetry traces and metrics (ADR 0030, ADR 0037). Not covered by the 1.x semver promise. tracerProvider and meterProvider are code-only.',
        properties: {
          enabled: { type: 'boolean' },
          recordIds: { type: 'boolean' },
          recordTenant: { type: 'boolean' },
          metricTenantAttribute: { type: 'boolean' },
          segmentSpans: { type: 'boolean' },
          propagateWebhooks: { type: 'boolean' },
          setupModule: { type: 'string', minLength: 1 },
        },
      },
      mcp: {
        type: 'object',
        additionalProperties: false,
        description:
          'Experimental MCP server settings (ADR 0030, ADR 0038): stdio identity, scopes, and limits. Not covered by the 1.x semver promise. Tools never take a tenant, owner, or env argument.',
        properties: {
          tenant: mcpIdentifierSchema(),
          principal: mcpIdentifierSchema(),
          owner: mcpIdentifierSchema(),
          scopes: {
            type: 'array',
            items: { type: 'string', enum: ['read', 'write', 'delivery'] },
          },
          maxUrlTtlSeconds: { type: 'integer', minimum: 30, maximum: 86_400 },
          allowedOrigins: {
            type: 'array',
            items: { type: 'string', minLength: 1 },
          },
          rateLimitPerMinute: {
            type: 'integer',
            minimum: 1,
            maximum: 100_000,
          },
          limitsOnRedisError: { type: 'string', enum: ['allow', 'deny'] },
          uploadRoot: { type: 'string', minLength: 1 },
          maxResults: { type: 'integer', minimum: 1, maximum: 100 },
          maxConcurrentOperations: {
            type: 'integer',
            minimum: 1,
            maximum: 20,
          },
          maxTextBytes: { type: 'integer', minimum: 1, maximum: 1_048_576 },
          maxUploadBytes: { type: 'integer', minimum: 1 },
        },
      },
      diagnostics: {
        type: 'object',
        additionalProperties: false,
        properties: {
          aiEnabled: { type: 'boolean' },
          aiProvider: {
            type: 'string',
            enum: ['openai', 'anthropic', 'gemini', 'custom'],
          },
          aiModel: { type: 'string', minLength: 1 },
          aiMaxCostUsd: { type: 'number', minimum: 0, maximum: 100 },
          aiRedact: { type: 'boolean' },
        },
      },
      safety: {
        type: 'object',
        additionalProperties: false,
        properties: {
          exif: { type: 'string', enum: ['gps', 'all', 'none'] },
          typeMaxBytes: {
            type: 'object',
            additionalProperties: { type: 'integer', minimum: 1 },
          },
          malwareScan: { type: 'string', enum: ['off', 'clamav'] },
          clamavHost: { type: 'string', minLength: 1 },
          clamavPort: { type: 'integer', minimum: 1, maximum: 65535 },
        },
      },
      remote: {
        type: 'object',
        additionalProperties: false,
        properties: {
          maxBytes: { type: 'integer', minimum: 1 },
          connectTimeoutMs: { type: 'integer', minimum: 100, maximum: 120000 },
          timeoutMs: { type: 'integer', minimum: 100, maximum: 3600000 },
          maxRedirects: { type: 'integer', minimum: 0, maximum: 10 },
          allowedPorts: {
            type: 'array',
            items: { type: 'integer', minimum: 1, maximum: 65535 },
          },
          allowPrivate: { type: 'boolean' },
          allowHosts: {
            type: 'array',
            items: { type: 'string', minLength: 1 },
          },
          denyHosts: { type: 'array', items: { type: 'string', minLength: 1 } },
        },
      },
      webhooks: {
        type: 'object',
        additionalProperties: false,
        properties: {
          allowLoopback: { type: 'boolean' },
          url: { type: 'string' },
          secret: { type: 'string', minLength: 1 },
        },
      },
      defaults: {
        type: 'object',
        additionalProperties: false,
        properties: {
          visibility: { type: 'string', enum: ['private', 'public'] },
          preserveOriginal: { type: 'boolean' },
          preset: { type: 'string', minLength: 1 },
          thumbnailWidth: { type: 'integer', enum: [320, 480] },
          maxFileBytes: { type: 'integer', minimum: 1 },
          allowedMimeTypes: {
            type: 'array',
            items: { type: 'string', minLength: 1 },
          },
          maxFilesPerBatch: { type: 'integer', minimum: 1, maximum: 100 },
          tenantQuotaBytes: { type: 'integer', minimum: 1 },
          allowPublicFiles: { type: 'boolean' },
          folders: { type: 'boolean' },
        },
      },
      presets: {
        type: 'object',
        additionalProperties: true,
      },
    },
  };
}
