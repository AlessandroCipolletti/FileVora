import { ERROR_CATALOG } from '../packages/filevora/dist/errors/catalog.js';
import { HTTP_ROUTES } from '../packages/filevora/dist/http/route-table.js';
import type { Manifest } from '../packages/filevora/dist/manifest/build.js';

export function buildOpenApi(manifest: Manifest): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of HTTP_ROUTES) {
    const openApiPath = route.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    const method = route.method.toLowerCase();
    const params = Array.from(route.path.matchAll(/:([A-Za-z0-9_]+)/g)).map(
      (match) => ({
        name: match[1],
        in: 'path',
        required: true,
        schema: { type: 'string' },
      }),
    );
    const hasBody = method === 'post' || method === 'put' || method === 'patch';
    paths[openApiPath] ??= {};
    paths[openApiPath][method] = {
      operationId: route.name,
      summary: `${route.method} ${route.path}`,
      'x-filevora-operation': route.operation,
      'x-filevora-auth': route.auth,
      ...(params.length > 0 ? { parameters: params } : {}),
      ...(hasBody
        ? {
            requestBody: {
              required: false,
              content: {
                'application/json': {
                  schema: { type: 'object', additionalProperties: true },
                },
              },
            },
          }
        : {}),
      responses: {
        '200': { description: 'Success' },
        '400': {
          description: 'Invalid request',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/FileSdkError' },
            },
          },
        },
        '401': {
          description: 'Unauthorized',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/FileSdkError' },
            },
          },
        },
        '403': {
          description: 'Forbidden',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/FileSdkError' },
            },
          },
        },
        '404': {
          description: 'Not found',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/FileSdkError' },
            },
          },
        },
      },
    };
  }
  paths['/health'] = {
    get: {
      operationId: 'health',
      summary: 'GET /health',
      'x-filevora-auth': 'none',
      responses: {
        '200': { description: 'Doctor report (healthy)' },
        '503': { description: 'Doctor report (unhealthy)' },
      },
    },
  };

  return {
    openapi: '3.1.0',
    info: {
      title: 'Filevora HTTP API',
      version: manifest.packageVersion,
      description:
        'Framework-neutral HTTP routes served by createFilesHandler() from filevora/http.',
    },
    components: {
      securitySchemes: {
        hostAuth: {
          type: 'http',
          scheme: 'bearer',
          description:
            'Host-owned authentication resolved by the authenticate() callback passed to createFilesHandler().',
        },
      },
      schemas: {
        FileSdkError: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message', 'httpStatus'],
              properties: {
                code: { type: 'string' },
                message: { type: 'string' },
                httpStatus: { type: 'integer' },
                requestId: { type: 'string' },
                documentationPath: { type: 'string' },
              },
            },
          },
        },
      },
    },
    paths,
  };
}

export function renderRestApiTable(): string {
  const rows = HTTP_ROUTES.map(
    (route) =>
      `| \`${route.method}\` | \`${route.path}\` | \`${route.operation}\` | \`${route.auth}\` |`,
  );
  rows.push('| `GET` | `/health` | `health` | `none` |');
  return [
    '| Method | Path | Operation | Auth |',
    '| --- | --- | --- | --- |',
    ...rows,
  ].join('\n');
}

export function renderErrorsTable(): string {
  const entries = Object.entries(ERROR_CATALOG).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const rows = entries.map(
    ([code, entry]) =>
      `| [\`${code}\`](../errors/${code}.md) | ${entry.httpStatus} | ${entry.retryable ? 'yes' : 'no'} |`,
  );
  return ['| Code | HTTP | Retryable |', '| --- | --- | --- |', ...rows].join(
    '\n',
  );
}

export function buildConfigSchema(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://github.com/AlessandroCipolletti/Filevora/schemas/config.schema.json',
    title: 'Filevora FilesOptions configuration',
    type: 'object',
    additionalProperties: false,
    properties: {
      provider: {
        type: 'string',
        enum: ['embedded', 'distributed'],
        default: 'embedded',
      },
      env: {
        type: 'string',
        enum: ['development', 'test', 'production'],
      },
      runtime: {
        type: 'string',
        enum: ['node', 'serverless', 'edge'],
      },
      singleHostAcknowledged: { type: 'boolean' },
      signingSecret: { type: 'string', minLength: 16 },
      signingSecrets: {
        type: 'array',
        items: { type: 'string', minLength: 16 },
        minItems: 1,
      },
      storage: {
        type: 'object',
        required: ['driver', 's3'],
        properties: {
          driver: { const: 's3' },
          s3: {
            type: 'object',
            required: ['bucket'],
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
              signedUrlTtlSeconds: { type: 'integer', minimum: 1 },
              uploadGrantTtlSeconds: { type: 'integer', minimum: 1 },
            },
          },
        },
      },
      metadata: {
        type: 'object',
        properties: {
          mode: { const: 'stored' },
          url: { type: 'string', minLength: 1 },
          filename: { type: 'string', minLength: 1 },
          schema: { type: 'string', minLength: 1 },
          autoMigrate: { type: 'boolean' },
        },
      },
      queue: {
        type: 'object',
        properties: {
          driver: { const: 'bullmq' },
          redisUrl: { type: 'string', minLength: 1 },
          pollIntervalMs: { type: 'integer', minimum: 1 },
          maxAttempts: { type: 'integer', minimum: 1, maximum: 20 },
          leaseSeconds: { type: 'integer', minimum: 1, maximum: 3600 },
          timeoutSeconds: { type: 'integer', minimum: 1, maximum: 86400 },
          backoffBaseMs: { type: 'integer', minimum: 100, maximum: 60000 },
        },
      },
      processing: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            enum: ['worker', 'inline', 'distributed', 'sync'],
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
        },
      },
      upload: {
        type: 'object',
        properties: {
          chunkBytes: { type: 'integer', minimum: 1 },
          maxFileBytes: { type: 'integer', minimum: 1 },
          sessionTtlSeconds: { type: 'integer', minimum: 1 },
        },
      },
      defaults: {
        type: 'object',
        properties: {
          preset: { type: 'string' },
          visibility: { type: 'string', enum: ['private', 'public'] },
          allowPublicFiles: { type: 'boolean' },
          allowedMimeTypes: { type: 'array', items: { type: 'string' } },
        },
      },
      retention: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean' },
          maxAgeDays: { type: 'integer', minimum: 1 },
          unusedAfterDays: { type: 'integer', minimum: 1 },
          cleanupIntervalMinutes: { type: 'integer', minimum: 1 },
        },
      },
    },
  };
}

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
        title: 'Doctor report',
        $ref: './diagnostics.schema.json',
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
