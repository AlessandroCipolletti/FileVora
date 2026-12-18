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
