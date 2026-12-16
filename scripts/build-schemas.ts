import {
  ENV_OPTION_MAP,
  type EnvVarKey,
} from '../packages/filevora/dist/config/schema.js';
import { ERROR_CATALOG } from '../packages/filevora/dist/errors/catalog.js';
import { HTTP_ROUTES } from '../packages/filevora/dist/http/route-table.js';
import { WEBHOOK_EVENT_NAMES } from '../packages/filevora/dist/webhooks/deliver.js';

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

interface TelemetryCatalogJson {
  spans: Array<{ name: string; kind: string; description: string }>;
  spanEvents: Array<{
    name: string;
    description: string;
    attributes: string[];
  }>;
  metrics: Array<{
    name: string;
    instrument: string;
    unit: string;
    description: string;
    attributes: string[];
  }>;
  attributes: Array<{
    key: string;
    type: string;
    spans: boolean;
    metrics: boolean;
    gate?: string;
    metricGate?: string;
    values?: string[];
    pattern?: string;
    description: string;
  }>;
}

/** Table cell text: pipes escaped, line breaks flattened. */
function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
}

function codeList(items: readonly string[]): string {
  return items.length === 0
    ? '—'
    : items.map((item) => `\`${item}\``).join(', ');
}

/** Generated tables for docs/reference/telemetry.md from `catalog.telemetry`. */
export function renderTelemetryTables(catalog: TelemetryCatalogJson): string {
  const spans = catalog.spans.map(
    (span) =>
      `| \`${span.name}\` | \`${span.kind}\` | ${cell(span.description)} |`,
  );
  const events = catalog.spanEvents.map(
    (event) =>
      `| \`${event.name}\` | ${codeList(event.attributes)} | ${cell(event.description)} |`,
  );
  const metrics = catalog.metrics.map(
    (metric) =>
      `| \`${metric.name}\` | ${metric.instrument} | \`${metric.unit}\` | ${codeList(metric.attributes)} | ${cell(metric.description)} |`,
  );
  const attributes = catalog.attributes.map((attribute) => {
    const on = [
      ...(attribute.spans ? ['spans'] : []),
      ...(attribute.metrics ? ['metrics'] : []),
    ].join(', ');
    const gates = [attribute.gate, attribute.metricGate]
      .filter((gate): gate is string => Boolean(gate))
      .map((gate) => `\`${gate}\``)
      .join(', ');
    const rule = attribute.values
      ? codeList(attribute.values)
      : attribute.pattern
        ? `\`${cell(attribute.pattern)}\``
        : '—';
    return `| \`${attribute.key}\` | ${attribute.type} | ${on} | ${gates || '—'} | ${rule} | ${cell(attribute.description)} |`;
  });
  return [
    '### Spans',
    '',
    '| Span | Kind | Description |',
    '| --- | --- | --- |',
    ...spans,
    '',
    '### Span events',
    '',
    '| Event | Attributes | Description |',
    '| --- | --- | --- |',
    ...events,
    '',
    '### Metrics',
    '',
    '| Metric | Instrument | Unit | Attributes | Description |',
    '| --- | --- | --- | --- | --- |',
    ...metrics,
    '',
    '### Attributes',
    '',
    '| Attribute | Type | On | Gate | Values or pattern | Description |',
    '| --- | --- | --- | --- | --- | --- |',
    ...attributes,
  ].join('\n');
}

type JsonSchemaJson = Record<string, unknown>;

interface McpCatalogJson {
  serverName: string;
  protocolVersions: { modern: string[]; legacy: string[] };
  sdk: { package: string; peerRange: string; optional: boolean };
  scopes: Array<{
    name: string;
    default: boolean;
    description: string;
    tools: string[];
    resources: string[];
  }>;
  schemas: Record<string, JsonSchemaJson>;
  tools: Array<{
    name: string;
    title: string;
    description: string;
    mode: string;
    stability: string;
    scope: string | null;
    operation: string | null;
    transports: string[];
    experimental: boolean;
    long?: boolean;
    requiresUploadRoot?: boolean;
    annotations: {
      readOnlyHint: boolean;
      destructiveHint: boolean;
      idempotentHint: boolean;
      openWorldHint: boolean;
    };
    inputSchema: JsonSchemaJson;
    outputSchema?: JsonSchemaJson;
  }>;
  resources: Array<{
    kind: string;
    uri: string;
    name: string;
    mimeType: string;
    scope: string | null;
    operation: string | null;
    listOperation?: string;
    stability: string;
  }>;
  neverExposed: { tools: string[]; operations: string[] };
}

function flag(value: boolean): string {
  return value ? 'yes' : '—';
}

function range(min: unknown, max: unknown, unit = ''): string {
  if (min === undefined && max === undefined) return '';
  if (min === undefined) return ` ≤ ${String(max)}${unit}`;
  if (max === undefined) return ` ≥ ${String(min)}${unit}`;
  return ` ${String(min)}..${String(max)}${unit}`;
}

/** Compact, table-safe type of one JSON Schema property (no `|`). */
function schemaTypeText(schema: JsonSchemaJson): string {
  const ref = schema.$ref;
  if (typeof ref === 'string') return `\`${ref.split('/').pop() ?? ref}\``;
  if ('const' in schema) return `\`${JSON.stringify(schema.const)}\``;
  if (Array.isArray(schema.enum)) {
    return schema.enum
      .map((value) => `\`${value === null ? 'null' : String(value)}\``)
      .join(', ');
  }
  if (Array.isArray(schema.anyOf)) {
    return (schema.anyOf as JsonSchemaJson[]).map(schemaTypeText).join(' or ');
  }
  const type = Array.isArray(schema.type)
    ? (schema.type as string[]).join(' or ')
    : typeof schema.type === 'string'
      ? schema.type
      : 'any';
  if (type === 'string') {
    const format =
      typeof schema.format === 'string' ? ` (${schema.format})` : '';
    return `string${range(schema.minLength, schema.maxLength, ' chars')}${format}`;
  }
  if (type === 'integer' || type === 'number') {
    return `${type}${range(schema.minimum, schema.maximum)}`;
  }
  if (type === 'array') {
    const items =
      schema.items && typeof schema.items === 'object'
        ? schemaTypeText(schema.items as JsonSchemaJson)
        : 'any';
    const max =
      typeof schema.maxItems === 'number' ? ` (≤ ${schema.maxItems})` : '';
    return `array of ${items}${max}`;
  }
  if (type === 'object' && typeof schema.additionalProperties === 'object') {
    const max =
      typeof schema.maxProperties === 'number'
        ? ` (≤ ${schema.maxProperties} keys)`
        : '';
    return `map of ${schemaTypeText(schema.additionalProperties as JsonSchemaJson)}${max}`;
  }
  return type;
}

/** One table of the top-level properties of an object schema. */
function fieldTable(schema: JsonSchemaJson): string[] {
  const properties = (schema.properties ?? {}) as Record<
    string,
    JsonSchemaJson
  >;
  const required = new Set((schema.required ?? []) as string[]);
  const names = Object.keys(properties);
  if (names.length === 0) return ['No fields.'];
  return [
    '| Field | Type | Required | Description |',
    '| --- | --- | --- | --- |',
    ...names.map((name) => {
      const property = properties[name] ?? {};
      const description =
        typeof property.description === 'string'
          ? cell(property.description)
          : '';
      return `| \`${name}\` | ${schemaTypeText(property)} | ${flag(required.has(name))} | ${description} |`;
    }),
  ];
}

/**
 * Generated MCP catalog for docs/mcp.md (region `mcp-tools`) from
 * `catalog.mcp` (ADR 0038).
 */
export function renderMcpTables(catalog: McpCatalogJson): string {
  const tools = catalog.tools.map((tool) => {
    const a = tool.annotations;
    return `| \`${tool.name}\` | ${tool.mode} | ${tool.scope ?? '—'} | ${tool.operation ? `\`${tool.operation}\`` : '—'} | ${tool.transports.join(', ')} | ${flag(a.readOnlyHint)} | ${flag(a.destructiveHint)} | ${flag(a.idempotentHint)} | ${flag(a.openWorldHint)} | ${flag(tool.long === true)} | ${tool.stability}${tool.experimental ? ' (`[Experimental]`)' : ''} |`;
  });
  const scopes = catalog.scopes.map(
    (scope) =>
      `| \`${scope.name}\` | ${flag(scope.default)} | ${codeList(scope.tools)} | ${codeList(scope.resources)} | ${cell(scope.description)} |`,
  );
  const details = catalog.tools.flatMap((tool) => [
    '',
    `#### \`${tool.name}\``,
    '',
    `${tool.title}.${tool.requiresUploadRoot ? ' Registered only when the operator configured an upload root.' : ''}`,
    '',
    cell(tool.description),
    '',
    'Input:',
    '',
    ...fieldTable(tool.inputSchema),
    '',
    'Output (`structuredContent`):',
    '',
    ...(tool.outputSchema
      ? fieldTable(tool.outputSchema)
      : ['No output schema.']),
  ]);
  const shared = Object.entries(catalog.schemas).flatMap(([name, schema]) => [
    '',
    `#### \`${name}\``,
    '',
    ...fieldTable(schema),
  ]);
  const resources = catalog.resources.map(
    (resource) =>
      `| \`${resource.uri}\` | ${resource.kind} | \`${resource.name}\` | \`${resource.mimeType}\` | ${resource.scope ?? '—'} | ${
        [resource.listOperation, resource.operation]
          .filter(Boolean)
          .map((op) => `\`${op as string}\``)
          .join(', ') || '—'
      } | ${resource.stability} |`,
  );
  return [
    `Server name \`${catalog.serverName}\`. Protocol revisions: ${codeList(catalog.protocolVersions.modern)} (modern) and ${codeList(catalog.protocolVersions.legacy)} (legacy, through \`initialize\`). Optional peer \`${catalog.sdk.package}\` \`${catalog.sdk.peerRange}\`.`,
    '',
    '### Tools',
    '',
    'RO = `readOnlyHint`, D = `destructiveHint`, I = `idempotentHint`, OW = `openWorldHint`. Long tools count toward `maxConcurrentOperations`. Operation = the `authorize()` operation (the HTTP route operation).',
    '',
    '| Tool | Mode | Scope | Operation | Transports | RO | D | I | OW | Long | Stability |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...tools,
    '',
    '### Scopes',
    '',
    '| Scope | Default | Tools | Resources | Grants |',
    '| --- | --- | --- | --- | --- |',
    ...scopes,
    '',
    '### Tool fields',
    '',
    'Top-level properties only; the full JSON Schemas are in `catalog.mcp.tools` of the manifest and in `tools/list`.',
    ...details,
    '',
    '### Shared output schemas',
    '',
    'Referenced from the tool fields above and, as `$ref`, from `catalog.mcp.schemas`.',
    ...shared,
    '',
    '### Resources',
    '',
    '| URI | Kind | Name | MIME type | Scope | Operations | Stability |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...resources,
    '',
    '### Never exposed',
    '',
    `No scope or transport exposes these tools: ${codeList(catalog.neverExposed.tools)}. No tool calls these operations: ${codeList(catalog.neverExposed.operations)}.`,
  ].join('\n');
}

export function renderEnvTable(): string {
  const keys = Object.keys(ENV_OPTION_MAP) as EnvVarKey[];
  const rows = keys.map((key) => {
    const entry = ENV_OPTION_MAP[key];
    const def = entry.default === null ? '—' : `\`${String(entry.default)}\``;
    const stability = entry.experimental ? '`experimental`' : '`stable`';
    return `| \`${key}\` | \`${entry.option}\` | ${def} | ${stability} |`;
  });
  return [
    '| Environment variable | `FilesOptions` path | Default | Stability |',
    '| --- | --- | --- | --- |',
    ...rows,
  ].join('\n');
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
