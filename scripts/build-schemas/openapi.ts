import { ERROR_CATALOG } from '../../packages/filevora/dist/errors/catalog.js';
import { HTTP_ROUTES } from '../../packages/filevora/dist/http/route-table.js';
import {
  buildEventLogEntrySchema,
  buildJobSummarySchema,
  buildUsageReportSchema,
} from './events.ts';

export function buildOpenApi(
  manifest: Record<string, unknown>,
): Record<string, unknown> {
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
    const queryParams =
      route.name === 'usage'
        ? [
            {
              name: 'ownerId',
              in: 'query',
              required: false,
              schema: { type: 'string' },
              description:
                'Narrow usage to one owner. Requires authorize usage.read.owner when different from the principal.',
            },
            {
              name: 'fresh',
              in: 'query',
              required: false,
              schema: { type: 'boolean' },
              description: 'Bypass the Redis usage cache.',
            },
          ]
        : [];
    paths[openApiPath] ??= {};
    paths[openApiPath][method] = {
      operationId: route.name,
      summary: route.experimental
        ? `${route.method} ${route.path} (experimental)`
        : `${route.method} ${route.path}`,
      'x-filevora-operation': route.operation,
      'x-filevora-auth': route.auth,
      ...(route.experimental ? { 'x-filevora-experimental': true } : {}),
      ...(params.length > 0 || queryParams.length > 0
        ? { parameters: [...params, ...queryParams] }
        : {}),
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
        '200':
          route.name === 'usage'
            ? {
                description: 'UsageReport',
                content: {
                  'application/json': {
                    schema: { $ref: '#/components/schemas/UsageReport' },
                  },
                },
              }
            : route.name === 'list-jobs'
              ? {
                  description: 'JobSummary page',
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        required: ['items', 'nextCursor'],
                        properties: {
                          items: {
                            type: 'array',
                            items: {
                              $ref: '#/components/schemas/JobSummary',
                            },
                          },
                          nextCursor: { type: ['string', 'null'] },
                        },
                      },
                    },
                  },
                }
              : route.name === 'get-job' ||
                  route.name === 'retry-job' ||
                  route.name === 'cancel-job' ||
                  route.name === 'reprocess'
                ? {
                    description: 'JobSummary',
                    content: {
                      'application/json': {
                        schema: { $ref: '#/components/schemas/JobSummary' },
                      },
                    },
                  }
                : route.name === 'list-events'
                  ? {
                      description: 'Event log page',
                      content: {
                        'application/json': {
                          schema: {
                            type: 'object',
                            required: ['events', 'nextCursor'],
                            properties: {
                              events: {
                                type: 'array',
                                items: {
                                  $ref: '#/components/schemas/EventLogEntry',
                                },
                              },
                              nextCursor: { type: ['string', 'null'] },
                            },
                          },
                        },
                      },
                    }
                  : route.name === 'stream-events'
                    ? {
                        description:
                          'Server-Sent Events. Each message: `id: <cursor>` and `data: <EventLogEntry JSON>`. Reconnect with `Last-Event-ID`.',
                        content: {
                          'text/event-stream': {
                            schema: {
                              $ref: '#/components/schemas/EventLogEntry',
                            },
                          },
                        },
                      }
                    : { description: 'Success' },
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
        ...(route.name === 'list-events' || route.name === 'stream-events'
          ? {
              '410': {
                description: 'EVENTS_CURSOR_EXPIRED',
                content: {
                  'application/json': {
                    schema: { $ref: '#/components/schemas/FileSdkError' },
                  },
                },
              },
            }
          : {}),
      },
    };
    if (route.name === 'hls-content' || route.name === 'hls-public') {
      describeHlsOperation(paths[openApiPath][method] as HlsOperation, route);
    }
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
      version: String(manifest.version ?? '1.0.0'),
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
        UsageReport: (() => {
          const schema = buildUsageReportSchema() as Record<string, unknown>;
          const { $schema: _schema, $id: _id, ...rest } = schema;
          return rest;
        })(),
        JobSummary: (() => {
          const schema = buildJobSummarySchema() as Record<string, unknown>;
          const { $schema: _schema, $id: _id, ...rest } = schema;
          return rest;
        })(),
        EventLogEntry: (() => {
          const schema = buildEventLogEntrySchema() as Record<string, unknown>;
          const { $schema: _schema, $id: _id, ...rest } = schema;
          return rest;
        })(),
      },
    },
    paths,
  };
}

export function renderRestApiTable(): string {
  const rows = HTTP_ROUTES.map(
    (route) =>
      `| \`${route.method}\` | \`${route.path}\` | \`${route.operation}\` | \`${route.auth}\` | ${route.experimental ? '`experimental`' : '`stable`'} |`,
  );
  rows.push('| `GET` | `/health` | `health` | `none` | `stable` |');
  return [
    '| Method | Path | Operation | Auth | Stability |',
    '| --- | --- | --- | --- | --- |',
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

type HlsOperation = {
  description?: string;
  parameters?: Array<{ name: string; description?: string }>;
  responses: Record<string, unknown>;
};

/**
 * Experimental HLS delivery routes: document the playlist/segment content
 * types, the 302 redirect mode, Range (206), and the path parameters. The
 * generic builder only knows JSON routes.
 */
function describeHlsOperation(
  operation: HlsOperation,
  route: (typeof HTTP_ROUTES)[number],
): void {
  const params = (route.request as { params?: Record<string, string> }).params;
  for (const parameter of operation.parameters ?? []) {
    const text = params?.[parameter.name];
    if (text) parameter.description = text;
  }
  operation.description =
    'Experimental HLS output (ADR 0036). Also answers HEAD (same headers, no body). ' +
    'Playlists are always served by Filevora; segments and init files redirect (302) to a ' +
    'short-lived presigned URL in redirect mode, or stream with Range support in proxy mode. ' +
    'A query string, or a path outside the package allowlist, is 403 DELIVERY_NOT_FOUND.';
  const bytes = { schema: { type: 'string', format: 'binary' } };
  const segments = {
    'video/mp4': bytes,
    'video/iso.segment': bytes,
    'video/mp2t': bytes,
  };
  const { '200': _generic, ...errors } = operation.responses;
  operation.responses = {
    '200': {
      description:
        'Playlist (always proxied) or init/segment bytes (proxy mode).',
      content: {
        'application/vnd.apple.mpegurl': { schema: { type: 'string' } },
        ...segments,
      },
    },
    '206': {
      description: 'Partial segment bytes for a Range request (proxy mode).',
      content: segments,
    },
    '302': {
      description:
        'Redirect mode: Location is a presigned storage URL valid for hls.segmentUrlTtlSeconds.',
      headers: { Location: { schema: { type: 'string', format: 'uri' } } },
    },
    ...errors,
  };
}
