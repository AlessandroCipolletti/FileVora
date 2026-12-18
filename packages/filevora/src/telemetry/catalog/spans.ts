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

export const STORAGE_OPERATIONS = [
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
