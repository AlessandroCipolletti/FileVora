import { WEBHOOK_EVENT_NAMES } from '../../packages/filevora/dist/webhooks/deliver.js';

function placeholderMetadataSchema(): Record<string, unknown> {
  return {
    type: 'object',
    required: ['v', 'width', 'height', 'aspectRatio', 'source'],
    additionalProperties: true,
    properties: {
      v: { const: 1 },
      thumbhash: { type: 'string', minLength: 1 },
      blurhash: { type: 'string', minLength: 1 },
      dominantColor: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
      isDark: { type: 'boolean' },
      textColor: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
      palette: {
        type: 'array',
        maxItems: 5,
        items: {
          type: 'object',
          required: ['color', 'weight'],
          additionalProperties: false,
          properties: {
            color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
            weight: { type: 'number', minimum: 0, maximum: 1 },
          },
        },
      },
      width: { type: 'integer', minimum: 1 },
      height: { type: 'integer', minimum: 1 },
      aspectRatio: { type: 'number', exclusiveMinimum: 0 },
      source: {
        type: 'string',
        enum: ['original', 'poster', 'pdf-page', 'thumbnail', 'variant'],
      },
    },
  };
}

function progressEventProperties(): Record<string, unknown> {
  return {
    schemaVersion: { const: 1 },
    fileId: { type: 'string', minLength: 1 },
    parentId: {
      description:
        'Folder parent id (1.10). Null when the file is at the root. Additive; schemaVersion stays 1.',
      type: ['string', 'null'],
    },
    jobId: { type: ['string', 'null'] },
    phase: { type: 'string', enum: ['upload', 'download', 'processing'] },
    state: { type: 'string', minLength: 1 },
    percentage: { type: ['number', 'null'], minimum: 0, maximum: 100 },
    etaMs: { type: ['number', 'null'], minimum: 0 },
    quiet: { type: 'boolean' },
    terminal: { type: 'boolean' },
    errorCode: { type: 'string', minLength: 1 },
    versions: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        required: ['version', 'status'],
        additionalProperties: true,
        properties: {
          version: { type: 'string', minLength: 1 },
          status: { type: 'string', enum: ['ready', 'failed'] },
          url: { type: 'string', minLength: 1 },
          mime: { type: 'string', minLength: 1 },
          bytes: { type: 'integer', minimum: 0 },
          hls: {
            description:
              'Experimental (ADR 0030): HLS package details, on versions.hls only. Never a URL.',
            type: 'object',
            required: [
              'packageId',
              'segmentSeconds',
              'segmentFormat',
              'audio',
              'renditions',
            ],
            additionalProperties: true,
            properties: {
              packageId: { type: 'string', minLength: 1 },
              segmentSeconds: { type: 'integer', minimum: 1 },
              segmentFormat: { type: 'string', enum: ['fmp4', 'ts'] },
              audio: { type: 'string', enum: ['shared', 'muxed', 'none'] },
              renditions: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['name', 'width', 'height', 'bitrate'],
                  additionalProperties: true,
                  properties: {
                    name: { type: 'string', minLength: 1 },
                    width: { type: 'integer', minimum: 1 },
                    height: { type: 'integer', minimum: 1 },
                    bitrate: { type: 'integer', minimum: 0 },
                    codecs: { type: 'string', minLength: 1 },
                  },
                },
              },
            },
          },
        },
      },
    },
    description: {
      type: 'object',
      required: ['status', 'terminal'],
      additionalProperties: true,
      properties: {
        status: { type: 'string', enum: ['pending', 'done', 'failed'] },
        terminal: { type: 'boolean' },
        errorCode: { const: 'DESCRIPTION_FAILED' },
      },
    },
    placeholder: {
      description:
        'Present once placeholder metadata is computed (1.9). Omitted until then.',
      oneOf: [placeholderMetadataSchema(), { type: 'null' }],
    },
  };
}

export function buildProgressEventSchema(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://github.com/AlessandroCipolletti/Filevora/schemas/progress-event.schema.json',
    title: 'Filevora ProgressEvent (SSE and JSON snapshot)',
    type: 'object',
    required: [
      'schemaVersion',
      'fileId',
      'jobId',
      'phase',
      'state',
      'percentage',
      'etaMs',
      'quiet',
      'terminal',
    ],
    additionalProperties: true,
    properties: progressEventProperties(),
  };
}

const usageTypeBucketSchema = {
  type: 'object',
  required: ['files', 'bytes'],
  additionalProperties: false,
  properties: {
    files: { type: 'integer', minimum: 0 },
    bytes: { type: 'integer', minimum: 0 },
  },
} as const;

const usageQuotaBlockSchema = {
  type: 'object',
  required: [
    'limitBytes',
    'usedBytes',
    'remainingBytes',
    'usedRatio',
    'counts',
    'source',
  ],
  additionalProperties: false,
  properties: {
    limitBytes: { type: ['integer', 'null'], minimum: 0 },
    usedBytes: { type: 'integer', minimum: 0 },
    remainingBytes: { type: ['integer', 'null'], minimum: 0 },
    usedRatio: { type: ['number', 'null'], minimum: 0, maximum: 1 },
    counts: { const: 'originals' },
    source: { type: 'string', enum: ['policy', 'config', 'none'] },
  },
} as const;

export function buildUsageReportSchema(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://github.com/AlessandroCipolletti/Filevora/schemas/usage-report.schema.json',
    title: 'Filevora UsageReport (GET /usage, files.getUsage)',
    type: 'object',
    required: [
      'schemaVersion',
      'tenantId',
      'ownerId',
      'generatedAt',
      'cached',
      'quota',
      'owner',
      'files',
      'byType',
      'storage',
      'trash',
    ],
    additionalProperties: false,
    properties: {
      schemaVersion: { const: 1 },
      tenantId: { type: 'string', minLength: 1 },
      ownerId: { type: ['string', 'null'] },
      generatedAt: { type: 'string', format: 'date-time' },
      cached: { type: 'boolean' },
      quota: usageQuotaBlockSchema,
      owner: {
        oneOf: [usageQuotaBlockSchema, { type: 'null' }],
      },
      files: {
        type: 'object',
        required: ['count'],
        additionalProperties: false,
        properties: { count: { type: 'integer', minimum: 0 } },
      },
      byType: {
        type: 'object',
        required: ['image', 'video', 'audio', 'document', 'text'],
        additionalProperties: false,
        properties: {
          image: usageTypeBucketSchema,
          video: usageTypeBucketSchema,
          audio: usageTypeBucketSchema,
          document: usageTypeBucketSchema,
          text: usageTypeBucketSchema,
          other: usageTypeBucketSchema,
        },
      },
      storage: {
        type: 'object',
        required: [
          'originalBytes',
          'physicalOriginalBytes',
          'dedupSavedBytes',
          'versionBytes',
          'pendingBytes',
          'totalBytes',
        ],
        additionalProperties: false,
        properties: {
          originalBytes: { type: 'integer', minimum: 0 },
          physicalOriginalBytes: { type: 'integer', minimum: 0 },
          dedupSavedBytes: { type: 'integer', minimum: 0 },
          versionBytes: { type: 'integer', minimum: 0 },
          pendingBytes: { type: 'integer', minimum: 0 },
          totalBytes: { type: 'integer', minimum: 0 },
        },
      },
      trash: {
        type: 'object',
        required: ['files', 'bytes'],
        additionalProperties: false,
        properties: {
          files: { type: 'integer', minimum: 0 },
          bytes: { type: 'integer', minimum: 0 },
        },
      },
    },
  };
}

export function buildJobSummarySchema(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://github.com/AlessandroCipolletti/Filevora/schemas/job-summary.schema.json',
    title: 'Filevora JobSummary (listJobs / getJob / retry / reprocess)',
    type: 'object',
    required: [
      'id',
      'fileId',
      'tenantId',
      'type',
      'state',
      'attempts',
      'maxAttempts',
      'errorCode',
      'errorMessage',
      'retryOf',
      'requestedBy',
      'queuedAt',
      'startedAt',
      'finishedAt',
      'updatedAt',
    ],
    additionalProperties: true,
    properties: {
      id: { type: 'string', minLength: 1 },
      fileId: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      type: { type: 'string', minLength: 1 },
      state: {
        type: 'string',
        enum: [
          'queued',
          'running',
          'processing',
          'succeeded',
          'failed',
          'cancelled',
          'lost',
          'retrying',
          'dead',
        ],
      },
      attempts: { type: 'integer', minimum: 0 },
      maxAttempts: { type: 'integer', minimum: 1 },
      errorCode: { type: ['string', 'null'] },
      errorMessage: { type: ['string', 'null'] },
      retryOf: { type: ['string', 'null'] },
      requestedBy: { type: 'string', minLength: 1 },
      queuedAt: { type: 'string', minLength: 1 },
      startedAt: { type: ['string', 'null'] },
      finishedAt: { type: ['string', 'null'] },
      updatedAt: { type: 'string', minLength: 1 },
      schemaVersion: { type: 'integer', minimum: 1 },
      createdAt: { type: 'string' },
      runAfter: { type: 'string' },
      result: { type: 'null' },
    },
  };
}

export function buildEventLogEntrySchema(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://github.com/AlessandroCipolletti/Filevora/schemas/event-log-entry.schema.json',
    title: 'Filevora event-log entry (listEvents / watchEvents)',
    type: 'object',
    required: [
      'id',
      'tenantId',
      'fileId',
      'type',
      'schemaVersion',
      'payload',
      'actor',
      'createdAt',
    ],
    additionalProperties: false,
    properties: {
      id: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      fileId: { type: ['string', 'null'] },
      type: { type: 'string', minLength: 1 },
      schemaVersion: { type: 'integer', minimum: 1 },
      payload: { type: 'object', additionalProperties: true },
      actor: { type: 'string', minLength: 1 },
      createdAt: { type: 'string', minLength: 1 },
    },
  };
}

export function buildWebhookBodySchema(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://github.com/AlessandroCipolletti/Filevora/schemas/webhook-body.schema.json',
    title: 'Filevora webhook POST body',
    type: 'object',
    required: [
      'schemaVersion',
      'eventId',
      'event',
      'timestamp',
      'fileId',
      'jobId',
      'phase',
      'state',
      'percentage',
      'etaMs',
      'quiet',
      'terminal',
    ],
    additionalProperties: true,
    properties: {
      ...progressEventProperties(),
      eventId: { type: 'string', minLength: 1 },
      event: { type: 'string', enum: [...WEBHOOK_EVENT_NAMES] },
      timestamp: { type: 'string', format: 'date-time' },
      trashReason: {
        type: ['string', 'null'],
        enum: ['user', 'retention', null],
      },
      purgeAfter: { type: ['string', 'null'], format: 'date-time' },
    },
  };
}
