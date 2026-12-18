import type { AttrInput } from './attributes.js';
import type {
  TelemetryMetricName,
  TelemetrySpanEventName,
  TelemetrySpanName,
} from './catalog.js';
import type { ResolvedTelemetry } from './types.js';

export type SpanKindName = 'internal' | 'client' | 'producer' | 'consumer';

/** `filevora.processing.step` values: one per expensive or remote step. */
export type ProcessingStep =
  | 'probe'
  | 'ffmpeg'
  | 'sharp'
  | 'poppler'
  | 'soffice'
  | 'gemini'
  | 'embedding'
  | 'placeholder'
  | 'smart_crop'
  | 's3';

/** `filevora.delivery.kind` values (D18). */
export type TelemetryDeliveryKind =
  'content' | 'proxy' | 'public' | 'redirect' | 'hls_playlist' | 'hls_segment';
export type AttrSource = AttrInput | (() => AttrInput);

/** A span handed to instrumented code. All methods are safe no-ops when not recording. */
export interface TelemetrySpan {
  readonly recording: boolean;
  set(attrs: AttrInput): void;
  event(name: TelemetrySpanEventName, attrs: AttrInput): void;
  /**
   * Record a failure (D15). `FileSdkError` with `httpStatus < 500` leaves the
   * status UNSET; anything else (or `forceError`, used for failed job
   * attempts) sets ERROR. Only the code and its catalog message are recorded.
   */
  fail(error: unknown, options?: { forceError?: boolean }): void;
}

/** A link to another span, carried as a W3C trace-context carrier. */
export interface TelemetryLink {
  carrier: Record<string, string>;
  type: 'enqueue' | 'retry_of';
}

/** Structural span context (keeps API types out of callers' signatures). */
export interface TelemetrySpanContext {
  traceId: string;
  spanId: string;
  traceFlags: number;
  isRemote?: boolean;
}

export interface TelemetrySpanOptions {
  kind?: SpanKindName;
  links?: TelemetryLink[];
  /** Start a new trace instead of a child of the active span. */
  root?: boolean;
  /**
   * Start time in epoch milliseconds, for a span recorded after its work ran
   * (a long-poll re-query is traced only when it returned events, D13).
   */
  startTime?: number;
  /**
   * `'always'`: any error ends the span with status ERROR, even a 4xx-class
   * `FileSdkError` (D15: a failed job attempt is an error). `CANCELLED` stays
   * UNSET with `filevora.outcome = cancelled`.
   */
  errorStatus?: 'always';
}

export interface Telemetry {
  /** API loaded and telemetry enabled. */
  readonly active: boolean;
  readonly settings: ResolvedTelemetry;
  span<T>(
    name: TelemetrySpanName,
    attrs: AttrSource,
    fn: (span: TelemetrySpan) => Promise<T> | T,
    opts?: TelemetrySpanOptions,
  ): Promise<T>;
  /** Operation span `filevora.<op>`, reusing an active Filevora operation span (D8). */
  operation<T>(
    op: string,
    attrs: AttrSource,
    fn: (span: TelemetrySpan) => Promise<T> | T,
  ): Promise<T>;
  /**
   * `filevora.delivery.serve` span (D8): reuses an active serve span (the
   * HTTP handler's) so HTTP plus service give one span; otherwise starts one
   * with `filevora.operation = delivery.sign` and the given kind.
   */
  serveSpan<T>(
    kind: TelemetryDeliveryKind,
    attrs: AttrSource,
    fn: (span: TelemetrySpan) => Promise<T> | T,
  ): Promise<T>;
  /**
   * Child span for one processing, storage, or AI step. Same as `span()`, plus
   * `filevora.processing.step` (on `filevora.processing.*` spans) and
   * `filevora.outcome` (`success`, `error`, or `cancelled` for a thrown
   * `CANCELLED`). Records `filevora.processing.step.duration` (and
   * `filevora.storage.operation.duration` for `s3`) with the same outcome,
   * also when the span does not record or is suppressed.
   */
  step<T>(
    step: ProcessingStep,
    name: TelemetrySpanName,
    attrs: AttrSource,
    fn: (span: TelemetrySpan) => Promise<T> | T,
    opts?: TelemetrySpanOptions,
  ): Promise<T>;
  /** Run `fn` with Filevora spans suppressed (SSE polling, HLS segment uploads). */
  suppressed<T>(fn: () => Promise<T> | T): Promise<T>;
  /** Set `http.route` on the host's active span (never on a Filevora span). */
  setHttpRoute(template: string): void;
  /** Add attributes to the active Filevora span. */
  setAttributes(attrs: AttrInput): void;
  /** Add a span event to the active Filevora span. */
  spanEvent(name: TelemetrySpanEventName, attrs: AttrInput): void;
  /**
   * W3C carrier (`traceparent`, optional `tracestate`; never `baggage` or
   * vendor headers) for the active span, or `undefined` when there is nothing
   * to carry.
   */
  injectCarrier(): Record<string, string> | undefined;
  /**
   * W3C `traceparent` of the active span whatever propagator is registered,
   * or `undefined` (stored for retry links, D7).
   */
  traceparent(): string | undefined;
  /**
   * Whether a real meter is registered (explicit `meterProvider` or the
   * global one). Call sites check it before building metric attributes, so a
   * process without a metrics SDK allocates nothing per call. Re-checked on
   * every read until an SDK appears (late registration, D17).
   */
  readonly metering: boolean;
  /**
   * Add to a counter (fire-and-forget, never throws). Attributes outside the
   * metric's catalog list are dropped (they throw in `env: 'test'`); ids never
   * reach metrics and `filevora.tenant.id` needs `metricTenantAttribute`.
   * Suppression (`suppressed()`) affects spans only: metrics recorded inside
   * a suppressed scope (HLS segment deliveries and uploads) still count.
   */
  count(metric: TelemetryMetricName, value: number, attrs: AttrInput): void;
  /** Record a histogram value. Same rules as `count`. */
  record(metric: TelemetryMetricName, value: number, attrs: AttrInput): void;
  /**
   * Register the `filevora.queue.depth` gauge callback (worker processes
   * only, D17): counts from `read()` (BullMQ `getJobCounts`), refreshed at
   * most every 15 s. Returns the function that unregisters it.
   */
  observeQueueDepth(read: () => Promise<Record<string, number>>): () => void;
}

const NOOP_SETTINGS: ResolvedTelemetry = Object.freeze({
  enabled: false,
  recordIds: true,
  recordTenant: false,
  metricTenantAttribute: false,
  segmentSpans: false,
  propagateWebhooks: false,
});

/** The span handed out when nothing records. */
export const NOOP_SPAN: TelemetrySpan = Object.freeze({
  recording: false,
  set() {},
  event() {},
  fail() {},
});

function noop(): void {}

/** The handle used when the API is absent or telemetry is disabled. */
export const NOOP_TELEMETRY: Telemetry = Object.freeze({
  active: false,
  settings: NOOP_SETTINGS,
  async span<T>(
    _name: TelemetrySpanName,
    _attrs: AttrSource,
    fn: (span: TelemetrySpan) => Promise<T> | T,
  ): Promise<T> {
    return fn(NOOP_SPAN);
  },
  async operation<T>(
    _op: string,
    _attrs: AttrSource,
    fn: (span: TelemetrySpan) => Promise<T> | T,
  ): Promise<T> {
    return fn(NOOP_SPAN);
  },
  async serveSpan<T>(
    _kind: TelemetryDeliveryKind,
    _attrs: AttrSource,
    fn: (span: TelemetrySpan) => Promise<T> | T,
  ): Promise<T> {
    return fn(NOOP_SPAN);
  },
  async step<T>(
    _step: ProcessingStep,
    _name: TelemetrySpanName,
    _attrs: AttrSource,
    fn: (span: TelemetrySpan) => Promise<T> | T,
  ): Promise<T> {
    return fn(NOOP_SPAN);
  },
  async suppressed<T>(fn: () => Promise<T> | T): Promise<T> {
    return fn();
  },
  setHttpRoute: noop,
  setAttributes: noop,
  spanEvent: noop,
  injectCarrier: () => undefined,
  traceparent: () => undefined,
  metering: false,
  count: noop,
  record: noop,
  observeQueueDepth: () => noop,
});
