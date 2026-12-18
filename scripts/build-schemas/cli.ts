export function buildDiagnosticsSchema(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://github.com/AlessandroCipolletti/Filevora/schemas/diagnostics.schema.json',
    title: 'Filevora doctor diagnostics report',
    type: 'object',
    required: ['ok', 'checks'],
    additionalProperties: true,
    properties: {
      ok: { type: 'boolean' },
      checks: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'status', 'message'],
          additionalProperties: true,
          properties: {
            id: { type: 'string', minLength: 1 },
            status: { type: 'string', enum: ['pass', 'warn', 'fail'] },
            message: { type: 'string' },
            fix: { type: 'string' },
          },
        },
      },
    },
  };
}

export function buildCliOutputSchema(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://github.com/AlessandroCipolletti/Filevora/schemas/cli-output.schema.json',
    title: 'Filevora CLI --json output envelope',
    oneOf: [
      {
        title: 'Success output',
        type: 'object',
        required: ['ok'],
        properties: {
          ok: { const: true },
        },
        additionalProperties: true,
      },
      {
        title: 'Trash purge-expired report',
        type: 'object',
        required: ['dryRun', 'filesPurged', 'bytesPurged', 'items'],
        additionalProperties: true,
        properties: {
          dryRun: { type: 'boolean' },
          filesPurged: { type: 'integer', minimum: 0 },
          bytesPurged: { type: 'integer', minimum: 0 },
          items: {
            type: 'array',
            items: {
              type: 'object',
              required: ['fileId', 'bytes'],
              additionalProperties: true,
              properties: {
                fileId: { type: 'string', minLength: 1 },
                bytes: { type: 'integer', minimum: 0 },
              },
            },
          },
        },
      },
      {
        title: 'Trash stats report',
        type: 'object',
        required: ['tenants', 'totalFiles', 'totalBytes'],
        additionalProperties: true,
        properties: {
          totalFiles: { type: 'integer', minimum: 0 },
          totalBytes: { type: 'integer', minimum: 0 },
          tenants: {
            type: 'array',
            items: {
              type: 'object',
              required: [
                'tenantId',
                'files',
                'bytes',
                'expiredFiles',
                'expiredBytes',
              ],
              additionalProperties: true,
              properties: {
                tenantId: { type: 'string', minLength: 1 },
                files: { type: 'integer', minimum: 0 },
                bytes: { type: 'integer', minimum: 0 },
                expiredFiles: { type: 'integer', minimum: 0 },
                expiredBytes: { type: 'integer', minimum: 0 },
              },
            },
          },
        },
      },
      {
        title: 'Usage report',
        $ref: './usage-report.schema.json',
      },
      {
        title: 'Doctor report',
        $ref: './diagnostics.schema.json',
      },
      {
        title: 'Jobs list page',
        type: 'object',
        required: ['items', 'nextCursor'],
        additionalProperties: true,
        properties: {
          items: {
            type: 'array',
            items: { $ref: './job-summary.schema.json' },
          },
          nextCursor: { type: ['string', 'null'] },
        },
      },
      {
        title: 'Job summary',
        $ref: './job-summary.schema.json',
      },
      {
        title: 'Bulk retry report',
        type: 'object',
        required: [
          'dryRun',
          'matched',
          'retried',
          'skipped',
          'limit',
          'jobs',
          'errors',
        ],
        additionalProperties: true,
        properties: {
          dryRun: { type: 'boolean' },
          matched: { type: 'integer', minimum: 0 },
          retried: { type: 'integer', minimum: 0 },
          skipped: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1 },
          jobs: {
            type: 'array',
            items: { $ref: './job-summary.schema.json' },
          },
          errors: {
            type: 'array',
            items: {
              type: 'object',
              required: ['jobId', 'code', 'message'],
              additionalProperties: true,
              properties: {
                jobId: { type: 'string' },
                code: { type: 'string' },
                message: { type: 'string' },
              },
            },
          },
        },
      },
      {
        title: 'Events page',
        type: 'object',
        required: ['events', 'nextCursor'],
        additionalProperties: true,
        properties: {
          events: {
            type: 'array',
            items: { $ref: './event-log-entry.schema.json' },
          },
          nextCursor: { type: ['string', 'null'] },
        },
      },
      {
        title: 'Dedup scan report',
        type: 'object',
        required: [
          'ok',
          'groups',
          'files',
          'logicalBytes',
          'potentialSavingsBytes',
        ],
        additionalProperties: true,
        properties: {
          ok: { const: true },
          groups: { type: 'integer', minimum: 0 },
          files: { type: 'integer', minimum: 0 },
          logicalBytes: { type: 'integer', minimum: 0 },
          potentialSavingsBytes: { type: 'integer', minimum: 0 },
          tenantId: { type: 'string', minLength: 1 },
        },
      },
      {
        title: 'Dedup backfill report',
        type: 'object',
        required: [
          'ok',
          'dryRun',
          'collapse',
          'contentsRegistered',
          'filesLinked',
          'groupsCollapsed',
          'filesRepointed',
          'objectsDeleted',
          'bytesDeleted',
          'errors',
        ],
        additionalProperties: true,
        properties: {
          ok: { const: true },
          dryRun: { type: 'boolean' },
          collapse: { type: 'boolean' },
          contentsRegistered: { type: 'integer', minimum: 0 },
          filesLinked: { type: 'integer', minimum: 0 },
          groupsCollapsed: { type: 'integer', minimum: 0 },
          filesRepointed: { type: 'integer', minimum: 0 },
          objectsDeleted: { type: 'integer', minimum: 0 },
          bytesDeleted: { type: 'integer', minimum: 0 },
          errors: {
            type: 'array',
            items: {
              type: 'object',
              required: ['message'],
              additionalProperties: true,
              properties: {
                message: { type: 'string' },
                fileIds: {
                  type: 'array',
                  items: { type: 'string' },
                },
              },
            },
          },
          tenantId: { type: 'string', minLength: 1 },
        },
      },
      {
        title: 'HLS package info (experimental)',
        type: 'object',
        required: [
          'fileId',
          'packageId',
          'segmentSeconds',
          'segmentFormat',
          'audio',
          'renditions',
          'bytes',
          'segmentCount',
          'durationMs',
          'createdAt',
        ],
        additionalProperties: true,
        properties: {
          fileId: { type: 'string', minLength: 1 },
          packageId: { type: 'string', minLength: 1 },
          segmentSeconds: { type: 'number', minimum: 0 },
          segmentFormat: { type: 'string', enum: ['fmp4', 'ts'] },
          audio: { type: 'string', enum: ['shared', 'muxed', 'none'] },
          bytes: { type: 'integer', minimum: 0 },
          segmentCount: { type: 'integer', minimum: 0 },
          durationMs: { type: ['number', 'null'], minimum: 0 },
          createdAt: { type: 'string' },
          renditions: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name', 'width', 'height', 'bitrate'],
              additionalProperties: true,
              properties: {
                name: { type: 'string', minLength: 1 },
                width: { type: 'integer', minimum: 0 },
                height: { type: 'integer', minimum: 0 },
                bitrate: { type: 'integer', minimum: 0 },
                codecs: { type: 'string' },
              },
            },
          },
        },
      },
      {
        title: 'Error output',
        type: 'object',
        required: ['ok', 'error'],
        properties: {
          ok: { const: false },
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              httpStatus: { type: 'integer' },
              requestId: { type: 'string' },
              documentationPath: { type: 'string' },
            },
            additionalProperties: true,
          },
        },
        additionalProperties: true,
      },
    ],
  };
}
