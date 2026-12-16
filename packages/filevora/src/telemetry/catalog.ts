/**
 * @experimental Telemetry catalog (ADR 0037): every span, span event, metric,
 * and attribute name Filevora may emit. Instrumentation uses only these names;
 * the manifest and the docs are generated from this file.
 */

import { MCP_TOOL_SPECS } from '../mcp/catalog.js';
import { FILEVORA_VERSION } from '../version.js';

/**
 * `filevora.mcp.tool` values: every catalog tool name plus the resource kinds
 * (a closed list, so the attribute is cardinality-safe on metrics).
 */
export const MCP_TELEMETRY_RESOURCE_KINDS = [
  'resource.file',
  'resource.text',
  'resource.list',
  'resource.static',
] as const;
const MCP_TELEMETRY_TOOLS: readonly string[] = [
  ...MCP_TOOL_SPECS.map((spec) => spec.name),
  ...MCP_TELEMETRY_RESOURCE_KINDS,
];

/** Instrumentation scope. No schema URL in 1.5.0 (ADR 0037). */
export const TELEMETRY_SCOPE = {
  name: 'filevora',
  version: FILEVORA_VERSION,
} as const;

type SpanKindName = 'internal' | 'client' | 'producer' | 'consumer';

interface SpanSpec {
  readonly name: string;
  readonly kind: SpanKindName;
  readonly description: string;
  readonly attributes: readonly string[];
}

/** Every distinct `HTTP_ROUTES[].operation`. A test compares it with the route table. */
export const TELEMETRY_OPERATIONS = [
  'upload.create',
  'upload.read',
  'upload.write',
  'upload.complete',
  'upload.abort',
  'file.read',
  'file.list',
  'file.delete',
  'file.trash',
  'file.restore',
  'file.purge',
  'file.move',
  'file.rename',
  'file.focus',
  'file.visibility',
  'file.import',
  'delivery.sign',
  'delivery.revoke',
  'dedup.report',
  'process.request',
  'job.read',
  'jobs.read',
  'jobs.retry',
  'jobs.retry.bulk',
  'jobs.cancel',
  'files.reprocess',
  'events.read',
  'retention.run',
  'trash.empty',
  'usage.read',
  'bulk.trash',
  'bulk.restore',
  'bulk.purge',
  'bulk.tags',
  'bulk.attrs',
  'bulk.visibility',
  'bulk.favorite',
  'bulk.libraryHidden',
  'bulk.reprocess',
  'bulk.read',
  'archive.create',
  'archive.read',
  'archive.cancel',
  'folder.create',
  'folder.list',
  'folder.contents',
  'folder.rename',
  'folder.move',
  'folder.delete',
  'folder.trash',
  'folder.restore',
] as const;

export type TelemetryOperation = (typeof TELEMETRY_OPERATIONS)[number];

const OPERATION_ATTRIBUTES = [
  'filevora.operation',
  'filevora.route',
  'filevora.upload.mode',
  'filevora.file.kind',
  'filevora.preset',
  'filevora.file.id',
  'filevora.job.id',
  'filevora.tenant.id',
  'filevora.bytes',
  'filevora.count',
  'filevora.outcome',
  'filevora.events.long_poll',
  'filevora.events.wait_ms',
  'filevora.events.count',
  'filevora.usage.cache_hit',
  'filevora.dedup.outcome',
  'filevora.delivery.cache_hit',
  'filevora.delivery.kind',
  'filevora.error.code',
  'error.type',
] as const;

const ERROR_ATTRIBUTES = ['filevora.error.code', 'error.type'] as const;

const STORAGE_OPERATIONS = [
  'put',
  'get',
  'get_range',
  'head',
  'delete',
  'delete_batch',
  'list',
  'multipart_create',
  'multipart_part',
  'multipart_complete',
  'multipart_abort',
] as const;

const OTHER_SPANS = [
  {
    name: 'filevora.delivery.serve',
    kind: 'internal',
    description:
      'Serves bytes or a redirect for a token, public, or HLS delivery request.',
    attributes: [
      'filevora.operation',
      'filevora.route',
      'filevora.delivery.kind',
      'filevora.delivery.range',
      'filevora.bytes',
      'filevora.file.id',
      'filevora.tenant.id',
      'filevora.outcome',
      ...ERROR_ATTRIBUTES,
    ],
  },
  {
    name: 'filevora.events.stream',
    kind: 'internal',
    description:
      'Sets up a server-sent event stream. Inner polling is not traced.',
    attributes: ['filevora.operation', 'filevora.route', ...ERROR_ATTRIBUTES],
  },
  {
    name: 'filevora.upload.sniff',
    kind: 'internal',
    description: 'Reads the first bytes of an upload to detect its type.',
    attributes: [
      'filevora.bytes',
      'filevora.file.kind',
      'filevora.outcome',
      ...ERROR_ATTRIBUTES,
    ],
  },
  {
    name: 'filevora.upload.assemble',
    kind: 'internal',
    description:
      'Joins uploaded parts and computes the checksum. `filevora.count` is the number of parts.',
    attributes: [
      'filevora.bytes',
      'filevora.count',
      'filevora.outcome',
      ...ERROR_ATTRIBUTES,
    ],
  },
  {
    name: 'filevora.upload.scan',
    kind: 'internal',
    description: 'Runs the configured malware scanner on an original.',
    attributes: ['filevora.bytes', 'filevora.outcome', ...ERROR_ATTRIBUTES],
  },
  {
    name: 'filevora.upload.download',
    kind: 'client',
    description: 'Downloads a remote URL for an import. Records the host only.',
    attributes: [
      'server.address',
      'filevora.bytes',
      'filevora.duration_ms',
      'filevora.outcome',
      ...ERROR_ATTRIBUTES,
    ],
  },
  {
    name: 'filevora.job.enqueue',
    kind: 'producer',
    description: 'Adds a processing job to the BullMQ queue.',
    attributes: [
      'messaging.system',
      'messaging.operation.type',
      'messaging.operation.name',
      'messaging.destination.name',
      'messaging.message.id',
      'filevora.job.type',
      'filevora.job.id',
      'filevora.file.id',
      'filevora.tenant.id',
      ...ERROR_ATTRIBUTES,
    ],
  },
  {
    name: 'filevora.job.process',
    kind: 'consumer',
    description:
      'Runs one processing job attempt. Linked to the enqueue span, not parented.',
    attributes: [
      'messaging.system',
      'messaging.operation.type',
      'messaging.operation.name',
      'messaging.destination.name',
      'messaging.message.id',
      'filevora.job.type',
      'filevora.job.id',
      'filevora.job.attempt',
      'filevora.job.terminal',
      'filevora.preset',
      'filevora.file.kind',
      'filevora.file.id',
      'filevora.tenant.id',
      'filevora.outcome',
      'filevora.link.type',
      ...ERROR_ATTRIBUTES,
    ],
  },
  ...(
    ['probe', 'ffmpeg', 'sharp', 'poppler', 'soffice', 'placeholder'] as const
  ).map((step) => ({
    name: `filevora.processing.${step}` as const,
    kind: 'internal' as const,
    description: `Runs the ${step} processing step. Arguments and output are never recorded.`,
    attributes: [
      'filevora.processing.step',
      'filevora.ffmpeg.operation',
      'filevora.preset',
      'filevora.outcome',
      ...ERROR_ATTRIBUTES,
    ],
  })),
  {
    name: 'filevora.processing.smart_crop',
    kind: 'internal',
    description:
      'Chooses a smart-crop box and encodes the twins. Coordinates, file ids, tenant ids, and names are never recorded.',
    attributes: [
      'filevora.processing.step',
      'filevora.outcome',
      'filevora.smart_crop.detector',
      'filevora.smart_crop.ratio',
      ...ERROR_ATTRIBUTES,
    ],
  },
  {
    name: 'filevora.hls.upload',
    kind: 'internal',
    description: 'Uploads HLS segments and playlists. No per-segment spans.',
    attributes: [
      'filevora.hls.segments',
      'filevora.hls.renditions',
      'filevora.bytes',
      'filevora.outcome',
      ...ERROR_ATTRIBUTES,
    ],
  },
  {
    name: 'filevora.hls.publish',
    kind: 'internal',
    description: 'Encodes and publishes an HLS package.',
    attributes: [
      'filevora.hls.segments',
      'filevora.hls.renditions',
      'filevora.bytes',
      'filevora.outcome',
      ...ERROR_ATTRIBUTES,
    ],
  },
  ...STORAGE_OPERATIONS.map((operation) => ({
    name: `filevora.storage.${operation}` as const,
    kind: 'client' as const,
    description: `S3 ${operation} call. Object keys and bucket names are never recorded.`,
    attributes: [
      'filevora.storage.operation',
      'filevora.bytes',
      'filevora.count',
      'filevora.outcome',
      ...ERROR_ATTRIBUTES,
    ],
  })),
  {
    name: 'filevora.ai.describe',
    kind: 'client',
    description: 'Gemini generateContent call for a file description.',
    attributes: [
      'gen_ai.operation.name',
      'gen_ai.request.model',
      'gen_ai.usage.input_tokens',
      'gen_ai.usage.output_tokens',
      'filevora.ai.inline',
      'filevora.outcome',
      ...ERROR_ATTRIBUTES,
    ],
  },
  {
    name: 'filevora.ai.embed',
    kind: 'client',
    description: 'Gemini embedContent call.',
    attributes: [
      'gen_ai.operation.name',
      'gen_ai.request.model',
      'gen_ai.usage.input_tokens',
      'filevora.outcome',
      ...ERROR_ATTRIBUTES,
    ],
  },
  {
    name: 'filevora.webhook.deliver',
    kind: 'client',
    description: 'Posts one webhook. The URL and host are never recorded.',
    attributes: [
      'filevora.webhook.event',
      'http.response.status_code',
      'filevora.outcome',
      ...ERROR_ATTRIBUTES,
    ],
  },
  {
    name: 'filevora.db.migrate',
    kind: 'internal',
    description: 'Applies metadata database migrations.',
    attributes: ['filevora.count', 'filevora.outcome', ...ERROR_ATTRIBUTES],
  },
  {
    name: 'filevora.retention.sweep',
    kind: 'internal',
    description: 'Runs one retention cleanup sweep.',
    attributes: ['filevora.count', 'filevora.outcome', ...ERROR_ATTRIBUTES],
  },
  {
    name: 'filevora.trash.purge_expired',
    kind: 'internal',
    description: 'Purges trashed files past their retention.',
    attributes: ['filevora.count', 'filevora.outcome', ...ERROR_ATTRIBUTES],
  },
  {
    name: 'filevora.jobs.reconcile',
    kind: 'internal',
    description: 'Marks lost jobs and reconciles job and event rows.',
    attributes: ['filevora.count', 'filevora.outcome', ...ERROR_ATTRIBUTES],
  },
  {
    name: 'filevora.usage.compute',
    kind: 'internal',
    description: 'Aggregates tenant or owner storage usage.',
    attributes: [
      'filevora.usage.cache_hit',
      'filevora.count',
      'filevora.outcome',
      ...ERROR_ATTRIBUTES,
    ],
  },
  {
    name: 'filevora.bulk',
    kind: 'internal',
    description:
      'Executes one bulk run (sync or the remaining work of an async job).',
    attributes: [
      'filevora.bulk.operation',
      'filevora.bulk.mode',
      'filevora.count',
      'filevora.outcome',
      'filevora.tenant.id',
      ...ERROR_ATTRIBUTES,
    ],
  },
  {
    name: 'filevora.bulk.chunk',
    kind: 'internal',
    description: 'Processes one chunk of an async bulk job.',
    attributes: [
      'filevora.bulk.operation',
      'filevora.count',
      'filevora.outcome',
      'filevora.tenant.id',
      ...ERROR_ATTRIBUTES,
    ],
  },
  {
    name: 'filevora.archive.stream',
    kind: 'internal',
    description:
      'Streams a minted ZIP archive after revalidation. Object keys are never recorded.',
    attributes: [
      'filevora.count',
      'filevora.bytes',
      'filevora.outcome',
      'filevora.tenant.id',
      ...ERROR_ATTRIBUTES,
    ],
  },
  {
    name: 'filevora.mcp.tool',
    kind: 'internal',
    description:
      'One MCP tool call or resource read (stdio or HTTP). Service operation spans nest under it. Never records arguments, URLs, paths, names, or content.',
    attributes: [
      'filevora.mcp.tool',
      'filevora.mcp.scope',
      'filevora.mcp.transport',
      'filevora.outcome',
      'filevora.tenant.id',
      ...ERROR_ATTRIBUTES,
    ],
  },
] as const satisfies readonly SpanSpec[];

export type TelemetrySpanName =
  `filevora.${TelemetryOperation}` | (typeof OTHER_SPANS)[number]['name'];

/** Every span name Filevora may start. */
export const TELEMETRY_SPANS: ReadonlyArray<{
  name: TelemetrySpanName;
  kind: SpanKindName;
  description: string;
  attributes: readonly string[];
}> = [
  ...TELEMETRY_OPERATIONS.map((operation) => ({
    name: `filevora.${operation}` as const,
    kind: 'internal' as const,
    description: `Operation span for \`${operation}\` (HTTP route or direct SDK call).`,
    attributes: OPERATION_ATTRIBUTES,
  })),
  ...OTHER_SPANS,
];

/** Span events. */
export const TELEMETRY_SPAN_EVENTS = [
  {
    name: 'filevora.event.written',
    description:
      'An event-log row was written. Lets a trace backend find the trace for an event id.',
    attributes: ['filevora.event.type', 'filevora.event.id'],
  },
] as const;

export type TelemetrySpanEventName =
  (typeof TELEMETRY_SPAN_EVENTS)[number]['name'];

const LONG_DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300,
  600, 1800, 3600, 7200, 14400,
] as const;

const STORAGE_DURATION_BUCKETS = [
  0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30,
  60,
] as const;

const UPLOAD_SIZE_BUCKETS = [
  1024, 10240, 102400, 1048576, 10485760, 52428800, 104857600, 524288000,
  1073741824, 5368709120, 10737418240,
] as const;

const ATTEMPT_BUCKETS = [1, 2, 3, 4, 5, 10, 20] as const;

const TELEMETRY_METRIC_LIST = [
  {
    name: 'filevora.upload.count',
    instrument: 'counter',
    unit: '{upload}',
    description:
      'Upload completions by mode and outcome. Counted once the upload is known (session found, URL import started); `filevora.error.code` on failures.',
    attributes: [
      'filevora.upload.mode',
      'filevora.outcome',
      'filevora.error.code',
    ],
  },
  {
    name: 'filevora.upload.size',
    instrument: 'histogram',
    unit: 'By',
    description: 'Size of successfully completed uploads.',
    attributes: ['filevora.upload.mode', 'filevora.file.kind'],
    buckets: UPLOAD_SIZE_BUCKETS,
  },
  {
    name: 'filevora.upload.duration',
    instrument: 'histogram',
    unit: 's',
    description:
      'Time from upload creation (session `created_at`) to completion; URL imports: download start to stored; text files: the call.',
    attributes: ['filevora.upload.mode', 'filevora.outcome'],
    buckets: LONG_DURATION_BUCKETS,
  },
  {
    name: 'filevora.job.count',
    instrument: 'counter',
    unit: '{job}',
    description:
      'Job attempt outcomes (`retried` = failed attempt with a retry left; `lost` from reconciliation).',
    attributes: [
      'filevora.job.type',
      'filevora.outcome',
      'filevora.error.code',
    ],
  },
  {
    name: 'filevora.job.duration',
    instrument: 'histogram',
    unit: 's',
    description: 'Duration of one processing job attempt.',
    attributes: ['filevora.job.type', 'filevora.outcome'],
    buckets: LONG_DURATION_BUCKETS,
  },
  {
    name: 'filevora.job.wait',
    instrument: 'histogram',
    unit: 's',
    description:
      'Time a job waited in the queue before an attempt started (includes retry backoff).',
    attributes: ['filevora.job.type'],
    buckets: LONG_DURATION_BUCKETS,
  },
  {
    name: 'filevora.job.attempts',
    instrument: 'histogram',
    unit: '{attempt}',
    description: 'Attempts used by a job when it reaches a terminal outcome.',
    attributes: ['filevora.job.type'],
    buckets: ATTEMPT_BUCKETS,
  },
  {
    name: 'filevora.queue.depth',
    instrument: 'observableGauge',
    unit: '{job}',
    description:
      'Jobs in the processing queue by state, read at most every 15 s. Reported by worker processes only: several workers report the same queue, so aggregate with max, not sum. The retention scheduler keeps one run in `delayed`.',
    attributes: ['filevora.queue.state'],
  },
  {
    name: 'filevora.processing.step.duration',
    instrument: 'histogram',
    unit: 's',
    description:
      'Duration of one processing step. S3 calls (also from uploads and delivery) count here as step `s3` and again, per operation, in `filevora.storage.operation.duration`: exclude step `s3` when adding step times.',
    attributes: ['filevora.processing.step', 'filevora.outcome'],
    buckets: LONG_DURATION_BUCKETS,
  },
  {
    name: 'filevora.delivery.count',
    instrument: 'counter',
    unit: '{request}',
    description:
      'HTTP delivery requests (token, public, HLS routes) by kind and status class, including HLS segments without spans and error responses. Direct SDK `open*` calls are not requests and are not counted.',
    attributes: ['filevora.delivery.kind', 'filevora.status_class'],
  },
  {
    name: 'filevora.delivery.bytes',
    instrument: 'counter',
    unit: 'By',
    description:
      'Content-Length of proxied 200/206 delivery responses (an aborted download still counts in full; 302 redirects count nothing).',
    attributes: ['filevora.delivery.kind'],
  },
  {
    name: 'filevora.storage.operation.duration',
    instrument: 'histogram',
    unit: 's',
    description:
      'Duration of S3 calls (`get` is time to first byte), also inside suppressed scopes such as HLS segment uploads.',
    attributes: ['filevora.storage.operation', 'filevora.outcome'],
    buckets: STORAGE_DURATION_BUCKETS,
  },
  {
    name: 'filevora.webhook.delivery.count',
    instrument: 'counter',
    unit: '{delivery}',
    description:
      'Webhook POST attempts. Blocked targets and network errors are `failed` without a status class.',
    attributes: ['filevora.outcome', 'filevora.status_class'],
  },
  {
    name: 'filevora.quota.rejections',
    instrument: 'counter',
    unit: '{rejection}',
    description: 'Requests rejected by a storage quota.',
    attributes: ['filevora.upload.mode', 'filevora.quota.source'],
  },
  {
    name: 'filevora.dedup.hits',
    instrument: 'counter',
    unit: '{hit}',
    description: 'Content deduplication hits when bytes were not stored again.',
    attributes: [
      'filevora.dedup.mode',
      'filevora.dedup.scope',
      'filevora.dedup.outcome',
    ],
  },
  {
    name: 'filevora.dedup.saved_bytes',
    instrument: 'counter',
    unit: 'By',
    description:
      'Original bytes not written to object storage because existing content was reused.',
    attributes: [
      'filevora.dedup.mode',
      'filevora.dedup.scope',
      'filevora.dedup.outcome',
    ],
  },
  {
    name: 'filevora.trash.operations',
    instrument: 'counter',
    unit: '{operation}',
    description: 'Trash, restore, purge, and empty operations.',
    attributes: ['filevora.trash.operation', 'filevora.trash.reason'],
  },
  {
    name: 'filevora.bulk.items',
    instrument: 'counter',
    unit: '{item}',
    description:
      'Bulk items processed in one run or chunk (success and per-item failure).',
    attributes: [
      'filevora.bulk.operation',
      'filevora.bulk.mode',
      'filevora.outcome',
    ],
  },
  {
    name: 'filevora.bulk.duration',
    instrument: 'histogram',
    unit: 's',
    description: 'Wall time for one bulk run (sync) or async chunk.',
    attributes: [
      'filevora.bulk.operation',
      'filevora.bulk.mode',
      'filevora.outcome',
    ],
    buckets: LONG_DURATION_BUCKETS,
  },
  {
    name: 'filevora.archive.count',
    instrument: 'counter',
    unit: '{file}',
    description: 'Files included in a streamed ZIP after revalidation.',
    attributes: ['filevora.outcome'],
  },
  {
    name: 'filevora.archive.bytes',
    instrument: 'counter',
    unit: 'By',
    description: 'Content-Length of a streamed ZIP archive.',
    attributes: ['filevora.outcome'],
  },
  {
    name: 'filevora.archive.duration',
    instrument: 'histogram',
    unit: 's',
    description: 'Time from stream open until the ZIP body finishes.',
    attributes: ['filevora.outcome'],
    buckets: LONG_DURATION_BUCKETS,
  },
  {
    name: 'filevora.placeholder.duration',
    instrument: 'histogram',
    unit: 's',
    description:
      'Duration of placeholder computation (ThumbHash, BlurHash, dominant color). Hash strings and color hex values are never recorded on spans or metrics.',
    attributes: ['filevora.outcome'],
    buckets: LONG_DURATION_BUCKETS,
  },
  {
    name: 'filevora.smart_crop.duration',
    instrument: 'histogram',
    unit: 's',
    description:
      'Duration of smart-crop detection and encodes. Coordinates, file ids, and tenant ids are never recorded.',
    attributes: ['filevora.smart_crop.detector', 'filevora.outcome'],
    buckets: LONG_DURATION_BUCKETS,
  },
  {
    name: 'filevora.smart_crop.count',
    instrument: 'counter',
    unit: '{run}',
    description:
      'Smart-crop runs by detector and outcome. Coordinates, file ids, and tenant ids are never recorded.',
    attributes: ['filevora.smart_crop.detector', 'filevora.outcome'],
  },
  {
    name: 'filevora.events.written',
    instrument: 'counter',
    unit: '{event}',
    description: 'Event-log rows written.',
    attributes: ['filevora.event.type'],
  },
  {
    name: 'filevora.mcp.tool.calls',
    instrument: 'counter',
    unit: '{call}',
    description:
      'MCP tool calls and resource reads by tool, transport, and outcome; error code on failures (including RATE_LIMITED and FORBIDDEN).',
    attributes: [
      'filevora.mcp.tool',
      'filevora.mcp.transport',
      'filevora.outcome',
      'filevora.error.code',
    ],
  },
  {
    name: 'filevora.mcp.limit.unavailable',
    instrument: 'counter',
    unit: '{decision}',
    description:
      'MCP limit decisions taken without the Redis limit store (timeout, error, or open circuit), by limit kind and the decision applied (allow = fail-open, deny = fail-closed).',
    attributes: [
      'filevora.mcp.limit',
      'filevora.mcp.limit.decision',
      'filevora.mcp.transport',
    ],
  },
] as const;

export type TelemetryMetricName =
  (typeof TELEMETRY_METRIC_LIST)[number]['name'];

/** Every metric Filevora may record. `filevora.tenant.id` is added only with `metricTenantAttribute`. */
export const TELEMETRY_METRICS: ReadonlyArray<{
  name: TelemetryMetricName;
  instrument: 'counter' | 'histogram' | 'observableGauge';
  unit: string;
  description: string;
  attributes: readonly string[];
  buckets?: readonly number[];
}> = TELEMETRY_METRIC_LIST;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/**
 * Tenant ids are host strings (Filevora never generates them): slugs, UUIDs,
 * `org:123`, domain names. Values with spaces, `@`, `/`, or longer than 128
 * characters are dropped rather than recorded.
 */
const TENANT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

interface AttributeSpec {
  readonly key: string;
  readonly type: 'string' | 'int' | 'double' | 'boolean';
  readonly spans: boolean;
  readonly metrics: boolean;
  readonly gate?: 'recordIds' | 'recordTenant' | 'metricTenantAttribute';
  /** Gate applied on metric points when it differs from `gate`. */
  readonly metricGate?: 'metricTenantAttribute';
  readonly values?: readonly string[];
  readonly pattern?: RegExp;
  readonly description: string;
}

const TELEMETRY_ATTRIBUTE_LIST = [
  {
    key: 'filevora.operation',
    type: 'string',
    spans: true,
    metrics: false,
    pattern: /^[a-z][a-zA-Z0-9._]{0,63}$/,
    description: 'Route-table operation name, e.g. `upload.complete`.',
  },
  {
    key: 'filevora.route',
    type: 'string',
    spans: true,
    metrics: false,
    // Route names are kebab-case, plus camelCase `semanticSearch`.
    pattern: /^[a-z][A-Za-z0-9-]{0,63}$/,
    description: 'Route name from the HTTP route table (HTTP only).',
  },
  {
    key: 'filevora.file.kind',
    type: 'string',
    spans: true,
    metrics: true,
    values: ['image', 'video', 'audio', 'document', 'text', 'other'],
    description: 'Coarse file kind derived from the MIME type.',
  },
  {
    key: 'filevora.preset',
    type: 'string',
    spans: true,
    metrics: false,
    pattern: NAME_PATTERN,
    description: 'Preset name.',
  },
  {
    key: 'filevora.job.type',
    type: 'string',
    spans: true,
    metrics: true,
    pattern: NAME_PATTERN,
    description: 'Processing job type, e.g. `preset`, `transform`, `hls`.',
  },
  {
    key: 'filevora.job.attempt',
    type: 'int',
    spans: true,
    metrics: false,
    description: 'Attempt number, starting at 1.',
  },
  {
    key: 'filevora.job.terminal',
    type: 'boolean',
    spans: true,
    metrics: false,
    description: 'Whether this attempt ended the job (no retry follows).',
  },
  {
    key: 'filevora.error.code',
    type: 'string',
    spans: true,
    metrics: true,
    // `_OTHER` only on metric points (errors outside the catalog); spans
    // carry it in `error.type` instead.
    pattern: /^(?:_OTHER|[A-Z][A-Z0-9_]{1,63})$/,
    description:
      'Filevora error code from the error catalog (`_OTHER` on metric points for errors outside it).',
  },
  {
    key: 'error.type',
    type: 'string',
    spans: true,
    metrics: false,
    pattern: /^(?:_OTHER|[A-Z][A-Z0-9_]{1,63})$/,
    description: 'Error code, or `_OTHER` for errors outside the catalog.',
  },
  {
    key: 'filevora.delivery.kind',
    type: 'string',
    spans: true,
    metrics: true,
    values: [
      'content',
      'proxy',
      'public',
      'redirect',
      'hls_playlist',
      'hls_segment',
    ],
    description: 'Delivery request kind.',
  },
  {
    key: 'filevora.delivery.range',
    type: 'boolean',
    spans: true,
    metrics: false,
    description: 'Whether the request asked for a byte range.',
  },
  {
    key: 'filevora.delivery.cache_hit',
    type: 'boolean',
    spans: true,
    metrics: false,
    description: 'Whether delivery URLs came from the Redis cache.',
  },
  {
    key: 'filevora.bytes',
    type: 'int',
    spans: true,
    metrics: false,
    description: 'Bytes handled by the operation.',
  },
  {
    key: 'filevora.duration_ms',
    type: 'double',
    spans: true,
    metrics: false,
    description: 'Duration of a sub-step in milliseconds.',
  },
  {
    key: 'filevora.upload.mode',
    type: 'string',
    spans: true,
    metrics: true,
    values: ['chunked', 'direct', 'url', 'text', 'transform'],
    description: 'How the file arrived (`transform` only on quota rejections).',
  },
  {
    key: 'filevora.outcome',
    type: 'string',
    spans: true,
    metrics: true,
    values: [
      'succeeded',
      'failed',
      'retried',
      'cancelled',
      'lost',
      'skipped',
      'success',
      'error',
    ],
    description: 'Result of the operation.',
  },
  {
    key: 'filevora.storage.operation',
    type: 'string',
    spans: true,
    metrics: true,
    values: STORAGE_OPERATIONS,
    description: 'S3 operation.',
  },
  {
    key: 'filevora.processing.step',
    type: 'string',
    spans: true,
    metrics: true,
    values: [
      'probe',
      'ffmpeg',
      'sharp',
      'poppler',
      'soffice',
      'gemini',
      'embedding',
      'placeholder',
      'smart_crop',
      's3',
    ],
    description: 'Processing step.',
  },
  {
    key: 'filevora.smart_crop.detector',
    type: 'string',
    spans: true,
    metrics: true,
    values: [
      'smartcrop',
      'attention',
      'entropy',
      'faces',
      'descriptions',
      'host',
      'manual',
    ],
    description:
      'Detector that produced the focus, or the configured source when detection did not return one. Not a coordinate.',
  },
  {
    key: 'filevora.smart_crop.ratio',
    type: 'string',
    spans: true,
    metrics: false,
    values: ['16:9', '9:16', '1:1', '4:3', '3:4'],
    description: 'Target ratio chosen for the smart crop. Spans only.',
  },
  {
    key: 'filevora.ffmpeg.operation',
    type: 'string',
    spans: true,
    metrics: false,
    values: [
      'transcode',
      'audio',
      'poster',
      'thumbnails',
      'sprite',
      'frames',
      'waveform',
      'hls',
      'recipe',
      'transform',
      'other',
    ],
    description:
      'What an FFmpeg run produces (ffprobe has its own `filevora.processing.probe` span). Arguments are never recorded.',
  },
  {
    key: 'filevora.hls.segments',
    type: 'int',
    spans: true,
    metrics: false,
    description: 'HLS segments uploaded.',
  },
  {
    key: 'filevora.hls.renditions',
    type: 'int',
    spans: true,
    metrics: false,
    description: 'HLS renditions encoded.',
  },
  {
    key: 'filevora.events.long_poll',
    type: 'boolean',
    spans: true,
    metrics: false,
    description: 'Whether `GET /events` was a long poll.',
  },
  {
    key: 'filevora.events.wait_ms',
    type: 'int',
    spans: true,
    metrics: false,
    description: 'Bounded long-poll wait requested, in milliseconds.',
  },
  {
    key: 'filevora.events.count',
    type: 'int',
    spans: true,
    metrics: false,
    description: 'Events returned.',
  },
  {
    key: 'filevora.event.type',
    type: 'string',
    spans: true,
    metrics: true,
    pattern: NAME_PATTERN,
    description: 'Event-log event type.',
  },
  {
    key: 'filevora.link.type',
    type: 'string',
    spans: true,
    metrics: false,
    values: ['enqueue', 'retry_of'],
    description: 'Why a job span links to another span (link attribute).',
  },
  {
    key: 'filevora.webhook.event',
    type: 'string',
    spans: true,
    metrics: false,
    pattern: NAME_PATTERN,
    description: 'Event type carried by a webhook.',
  },
  {
    key: 'filevora.usage.cache_hit',
    type: 'boolean',
    spans: true,
    metrics: false,
    description: 'Whether the usage report came from the Redis cache.',
  },
  {
    key: 'filevora.dedup.mode',
    type: 'string',
    spans: false,
    metrics: true,
    values: ['off', 'share', 'return-existing'],
    description: 'Resolved dedup mode for the hit.',
  },
  {
    key: 'filevora.dedup.scope',
    type: 'string',
    spans: false,
    metrics: true,
    values: ['owner', 'tenant'],
    description: 'Dedup lookup scope from configuration.',
  },
  {
    key: 'filevora.dedup.outcome',
    type: 'string',
    spans: true,
    metrics: true,
    values: ['shared', 'returned-existing', 'stored', 'instant'],
    description:
      'Dedup result: shared content, returned existing file, first store, or instant upload.',
  },
  {
    key: 'filevora.count',
    type: 'int',
    spans: true,
    metrics: false,
    description: 'Items affected (files, rows, keys).',
  },
  {
    key: 'filevora.ai.inline',
    type: 'boolean',
    spans: true,
    metrics: false,
    description: 'Whether the file was sent inline instead of uploaded.',
  },
  {
    key: 'filevora.queue.state',
    type: 'string',
    spans: false,
    metrics: true,
    values: ['waiting', 'active', 'delayed', 'failed'],
    description: 'Queue state (`waiting` includes prioritized jobs).',
  },
  {
    key: 'filevora.status_class',
    type: 'string',
    spans: false,
    metrics: true,
    values: ['1xx', '2xx', '3xx', '4xx', '5xx'],
    description: 'HTTP status class.',
  },
  {
    key: 'filevora.quota.source',
    type: 'string',
    spans: false,
    metrics: true,
    values: ['policy', 'config'],
    description: 'Where the rejecting quota came from.',
  },
  {
    key: 'filevora.trash.operation',
    type: 'string',
    spans: false,
    metrics: true,
    values: ['trash', 'restore', 'purge', 'empty'],
    description: 'Trash operation.',
  },
  {
    key: 'filevora.trash.reason',
    type: 'string',
    spans: false,
    metrics: true,
    values: ['user', 'retention', 'expired'],
    description: 'Why the trash operation ran.',
  },
  {
    key: 'filevora.bulk.operation',
    type: 'string',
    spans: true,
    metrics: true,
    values: [
      'trash',
      'restore',
      'purge',
      'tags',
      'attrs',
      'visibility',
      'favorite',
      'libraryHidden',
      'reprocess',
    ],
    description: 'Bulk request operation (not the bulk.* authorize gate name).',
  },
  {
    key: 'filevora.bulk.mode',
    type: 'string',
    spans: true,
    metrics: true,
    values: ['sync', 'async'],
    description: 'Whether the bulk run executed inline or as a durable job.',
  },
  {
    key: 'filevora.mcp.tool',
    type: 'string',
    spans: true,
    metrics: true,
    values: MCP_TELEMETRY_TOOLS,
    description:
      'MCP tool name from the tool catalog, or the resource kind (`resource.file`, `resource.text`, `resource.list`, `resource.static`).',
  },
  {
    key: 'filevora.mcp.scope',
    type: 'string',
    spans: true,
    metrics: false,
    values: ['read', 'write', 'delivery', 'none'],
    description:
      'Scope the MCP tool needs (`none` for diagnostic tools and static resources).',
  },
  {
    key: 'filevora.mcp.transport',
    type: 'string',
    spans: true,
    metrics: true,
    values: ['stdio', 'http'],
    description: 'MCP transport.',
  },
  {
    key: 'filevora.mcp.limit',
    type: 'string',
    spans: false,
    metrics: true,
    values: ['rate', 'concurrency'],
    description: 'MCP limit kind.',
  },
  {
    key: 'filevora.mcp.limit.decision',
    type: 'string',
    spans: false,
    metrics: true,
    values: ['allow', 'deny'],
    description:
      'Decision applied without the limit store (`allow` = fail-open, `deny` = fail-closed).',
  },
  {
    key: 'server.address',
    type: 'string',
    spans: true,
    metrics: false,
    pattern: /^[A-Za-z0-9.-]{1,253}$|^\[?[0-9a-fA-F:.]+\]?$/,
    description: 'Remote host name for URL imports (never the path or query).',
  },
  {
    key: 'http.response.status_code',
    type: 'int',
    spans: true,
    metrics: false,
    description: 'HTTP status of an outgoing call.',
  },
  {
    key: 'messaging.system',
    type: 'string',
    spans: true,
    metrics: false,
    values: ['bullmq'],
    description: 'Messaging system.',
  },
  {
    key: 'messaging.operation.type',
    type: 'string',
    spans: true,
    metrics: false,
    values: ['send', 'process'],
    description: 'Messaging operation type.',
  },
  {
    key: 'messaging.operation.name',
    type: 'string',
    spans: true,
    metrics: false,
    values: ['add', 'process'],
    description: 'Messaging operation name.',
  },
  {
    key: 'messaging.destination.name',
    type: 'string',
    spans: true,
    metrics: false,
    pattern: /^[A-Za-z0-9._:-]{1,128}$/,
    description: 'Queue name.',
  },
  {
    key: 'gen_ai.operation.name',
    type: 'string',
    spans: true,
    metrics: false,
    values: ['generate_content', 'embeddings'],
    description: 'GenAI operation.',
  },
  {
    key: 'gen_ai.request.model',
    type: 'string',
    spans: true,
    metrics: false,
    pattern: /^[A-Za-z0-9._/-]{1,80}$/,
    description: 'GenAI model name.',
  },
  {
    key: 'gen_ai.usage.input_tokens',
    type: 'int',
    spans: true,
    metrics: false,
    description: 'Input tokens reported by the model.',
  },
  {
    key: 'gen_ai.usage.output_tokens',
    type: 'int',
    spans: true,
    metrics: false,
    description: 'Output tokens reported by the model.',
  },
  {
    key: 'filevora.file.id',
    type: 'string',
    spans: true,
    metrics: false,
    gate: 'recordIds',
    pattern: ID_PATTERN,
    description: 'File id (spans only; `recordIds`).',
  },
  {
    key: 'filevora.job.id',
    type: 'string',
    spans: true,
    metrics: false,
    gate: 'recordIds',
    pattern: ID_PATTERN,
    description: 'Job id (spans only; `recordIds`).',
  },
  {
    key: 'messaging.message.id',
    type: 'string',
    spans: true,
    metrics: false,
    gate: 'recordIds',
    pattern: ID_PATTERN,
    description: 'BullMQ job id (spans only; `recordIds`).',
  },
  {
    key: 'filevora.event.id',
    type: 'string',
    spans: true,
    metrics: false,
    gate: 'recordIds',
    pattern: ID_PATTERN,
    description: 'Event-log id (span events only; `recordIds`).',
  },
  {
    key: 'filevora.tenant.id',
    type: 'string',
    spans: true,
    metrics: true,
    gate: 'recordTenant',
    metricGate: 'metricTenantAttribute',
    pattern: TENANT_PATTERN,
    description:
      'Tenant id. Spans need `recordTenant`; metric points need `metricTenantAttribute`.',
  },
] as const satisfies readonly AttributeSpec[];

export type TelemetryAttributeKey =
  (typeof TELEMETRY_ATTRIBUTE_LIST)[number]['key'];

/** Attribute allowlist with value rules. Anything else is dropped (or throws in `env: 'test'`). */
export const TELEMETRY_ATTRIBUTES: ReadonlyArray<
  AttributeSpec & { key: TelemetryAttributeKey }
> = TELEMETRY_ATTRIBUTE_LIST;
