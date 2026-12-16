import type {
  Context,
  Link,
  Span,
  SpanContext,
  Tracer,
  TracerProvider,
} from '@opentelemetry/api';
import { ERROR_CATALOG } from '../errors/catalog.js';
import { isFileSdkError } from '../errors/error.js';
import { loadOtelApi, otelApiInfo, type OtelApi } from './api.js';
import { isNoopMeter, MetricInstruments } from './metrics.js';
import {
  type AttrInput,
  spanAttributes,
  TelemetryAttributeError,
} from './attributes.js';
import {
  TELEMETRY_SCOPE,
  TELEMETRY_SPANS,
  type TelemetryMetricName,
  type TelemetrySpanEventName,
  type TelemetrySpanName,
} from './catalog.js';
import type { ResolvedTelemetry } from './types.js';

/**
 * Internal telemetry facade (ADR 0037). Instrumentation calls only this
 * surface. With `@opentelemetry/api` absent or `telemetry.enabled: false`
 * every method is a constant no-op; with the API present every OTel call is
 * wrapped so a throwing provider never changes an operation's result.
 */

export type { AttrInput } from './attributes.js';

type SpanKindName = 'internal' | 'client' | 'producer' | 'consumer';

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
type AttrSource = AttrInput | (() => AttrInput);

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

const SPAN_NAMES = new Set<string>(TELEMETRY_SPANS.map((span) => span.name));
/** Spans whose catalog entry lists `filevora.processing.step`. */
const STEP_TAGGED = new Set<string>(
  TELEMETRY_SPANS.filter((span) =>
    (span.attributes as readonly string[]).includes('filevora.processing.step'),
  ).map((span) => span.name),
);

/** Storage spans are `filevora.storage.<operation>`. */
const STORAGE_SPAN_PREFIX = 'filevora.storage.';

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/** A W3C `traceparent` header value (version `00`). */
export function isTraceparent(value: unknown): value is string {
  return typeof value === 'string' && TRACEPARENT.test(value);
}
/** W3C limit for `tracestate` (512 characters); longer values are dropped. */
const MAX_TRACESTATE = 512;

function spanKind(api: OtelApi, kind: SpanKindName | undefined) {
  switch (kind) {
    case 'client':
      return api.SpanKind.CLIENT;
    case 'producer':
      return api.SpanKind.PRODUCER;
    case 'consumer':
      return api.SpanKind.CONSUMER;
    default:
      return api.SpanKind.INTERNAL;
  }
}

interface Keys {
  telemetry: symbol;
  operation: symbol;
  serve: symbol;
  span: symbol;
  suppress: symbol;
}

let keys: Keys | undefined;

function contextKeys(api: OtelApi): Keys {
  keys ??= {
    telemetry: api.createContextKey('filevora.telemetry'),
    operation: api.createContextKey('filevora.telemetry.operation'),
    serve: api.createContextKey('filevora.delivery.serve'),
    span: api.createContextKey('filevora.telemetry.span'),
    suppress: api.createContextKey('filevora.telemetry.suppress'),
  };
  return keys;
}

/** Run a telemetry call. Failures are swallowed, except catalog errors in tests. */
function safe<T>(call: () => T): T | undefined {
  try {
    return call();
  } catch (error) {
    if (error instanceof TelemetryAttributeError) throw error;
    return undefined;
  }
}

function resolveAttrs(attrs: AttrSource): AttrInput {
  return typeof attrs === 'function' ? attrs() : attrs;
}

/**
 * Run `fn` inside `ctx`. If the context manager itself throws before `fn`
 * runs, run `fn` without it; errors from `fn` propagate unchanged.
 */
function runWith<T>(api: OtelApi, ctx: Context | undefined, fn: () => T): T {
  if (!ctx) return fn();
  let entered = false;
  try {
    return api.context.with(ctx, () => {
      entered = true;
      return fn();
    });
  } catch (error) {
    if (entered) throw error;
    return fn();
  }
}

function errorCode(error: unknown): string {
  return isFileSdkError(error) ? String(error.code) : '_OTHER';
}

/** `filevora.error.code` for a metric point: the SDK error code, else `_OTHER`. */
export function metricErrorCode(error: unknown): string {
  return errorCode(error);
}

function catalogMessage(code: string): string {
  const spec = (ERROR_CATALOG as Record<string, { message?: string }>)[code];
  return spec?.message ?? 'redacted';
}

class RecordingSpan implements TelemetrySpan {
  private readonly span: Span;
  private readonly owner: OtelTelemetry;
  private readonly sampled: boolean;
  /**
   * Set by `end()`. Work launched in the background from inside a span (the
   * URL-import download) keeps its context after the span ended: an ended
   * span is never reused as the operation span and ignores later writes.
   */
  private done = false;
  /**
   * `filevora.error.code` set explicitly before the error reached `fail`
   * (a job failure rethrown as a plain `Error('CODE: message')`).
   */
  private explicitCode: string | undefined;

  constructor(span: Span, owner: OtelTelemetry) {
    this.span = span;
    this.owner = owner;
    this.sampled = safe(() => span.isRecording()) === true;
  }

  get ended(): boolean {
    return this.done;
  }

  get recording(): boolean {
    return this.sampled && !this.done;
  }

  set(attrs: AttrInput): void {
    if (!this.recording) return;
    const values = safe(() =>
      spanAttributes(attrs, this.owner.settings, this.owner.env),
    );
    if (values && Object.keys(values).length > 0) {
      const code = values['filevora.error.code'];
      if (typeof code === 'string') this.explicitCode = code;
      safe(() => this.span.setAttributes(values));
    }
  }

  event(name: TelemetrySpanEventName, attrs: AttrInput): void {
    if (!this.recording) return;
    const values = safe(() =>
      spanAttributes(attrs, this.owner.settings, this.owner.env),
    );
    safe(() => this.span.addEvent(name, values ?? {}));
  }

  fail(error: unknown, options?: { forceError?: boolean }): void {
    if (!this.recording) return;
    const code = isFileSdkError(error)
      ? String(error.code)
      : (this.explicitCode ?? errorCode(error));
    if (code === 'CANCELLED' && options?.forceError) {
      // A cancelled job is not a failure (D15).
      this.set({ 'filevora.outcome': 'cancelled' });
      return;
    }
    const clientError =
      isFileSdkError(error) && error.httpStatus < 500 && !options?.forceError;
    this.set({
      'error.type': code,
      ...(code === '_OTHER' ? {} : { 'filevora.error.code': code }),
    });
    if (clientError) return;
    safe(() =>
      this.span.setStatus({ code: this.owner.api.SpanStatusCode.ERROR }),
    );
    safe(() =>
      this.span.recordException({ name: code, message: catalogMessage(code) }),
    );
  }

  end(): void {
    if (this.done) return;
    this.done = true;
    safe(() => this.span.end());
  }
}

class OtelTelemetry implements Telemetry {
  readonly active = true;
  readonly settings: ResolvedTelemetry;
  readonly env: string;
  readonly api: OtelApi;
  private readonly keys: Keys;
  private tracerCache: Tracer | undefined;
  private readonly metrics: MetricInstruments;

  constructor(api: OtelApi, settings: ResolvedTelemetry, env: string) {
    this.api = api;
    this.settings = settings;
    this.env = env;
    this.keys = contextKeys(api);
    this.metrics = new MetricInstruments(api, settings, env);
  }

  private tracer(): Tracer | undefined {
    if (this.tracerCache) return this.tracerCache;
    const provider = (this.settings.tracerProvider ??
      safe(() => this.api.trace.getTracerProvider())) as
      TracerProvider | undefined;
    const tracer = safe(() =>
      provider?.getTracer(TELEMETRY_SCOPE.name, TELEMETRY_SCOPE.version),
    );
    if (tracer && typeof tracer.startSpan === 'function') {
      this.tracerCache = tracer;
      return tracer;
    }
    return undefined;
  }

  private activeContext(): Context | undefined {
    return safe(() => this.api.context.active());
  }

  private links(list: TelemetryLink[] | undefined): Link[] | undefined {
    if (!list?.length) return undefined;
    const links: Link[] = [];
    for (const link of list) {
      const context = linkFromCarrier(link.carrier);
      if (context) {
        links.push({
          context: context as SpanContext,
          attributes: { 'filevora.link.type': link.type },
        });
      }
    }
    return links.length > 0 ? links : undefined;
  }

  span<T>(
    name: TelemetrySpanName,
    attrs: AttrSource,
    fn: (span: TelemetrySpan) => Promise<T> | T,
    opts?: TelemetrySpanOptions,
  ): Promise<T> {
    return this.start(name, attrs, fn, opts);
  }

  private async start<T>(
    name: TelemetrySpanName,
    attrs: AttrSource,
    fn: (span: TelemetrySpan) => Promise<T> | T,
    opts: TelemetrySpanOptions | undefined,
    role?: 'operation' | 'serve',
  ): Promise<T> {
    const api = this.api;
    const parent = this.activeContext();
    // Untraced path: still carry the handle so `currentTelemetry()` works below.
    const untraced = () =>
      runWith(
        api,
        safe(() => parent?.setValue(this.keys.telemetry, this)),
        () => fn(NOOP_SPAN),
      );
    if (!parent || parent.getValue(this.keys.suppress) === true) {
      return untraced();
    }
    const tracer = this.tracer();
    const links = safe(() => this.links(opts?.links));
    const span = safe(() =>
      tracer?.startSpan(
        name,
        {
          kind: spanKind(api, opts?.kind),
          ...(links ? { links } : {}),
          ...(opts?.startTime !== undefined
            ? { startTime: opts.startTime }
            : {}),
        },
        opts?.root ? api.ROOT_CONTEXT : parent,
      ),
    );
    if (!span) return untraced();
    // A new trace (a queued job) does not inherit the caller's Filevora
    // context either: no operation or serve span to reuse.
    const base = opts?.root ? api.ROOT_CONTEXT : parent;

    const wrapped = new RecordingSpan(span, this);
    if (wrapped.recording) {
      try {
        const input = safe(() => resolveAttrs(attrs));
        if (input) wrapped.set(input);
      } catch (error) {
        wrapped.end();
        throw error;
      }
    }
    const ctx = safe(() => {
      let next = api.trace
        .setSpan(base, span)
        .setValue(this.keys.telemetry, this)
        .setValue(this.keys.span, wrapped);
      if (role) next = next.setValue(this.keys[role], wrapped);
      return next;
    });
    try {
      return await runWith(api, ctx, () => fn(wrapped));
    } catch (error) {
      safe(() =>
        wrapped.fail(
          error,
          opts?.errorStatus === 'always' ? { forceError: true } : undefined,
        ),
      );
      throw error;
    } finally {
      wrapped.end();
    }
  }

  async operation<T>(
    op: string,
    attrs: AttrSource,
    fn: (span: TelemetrySpan) => Promise<T> | T,
  ): Promise<T> {
    const name = `filevora.${op}`;
    if (!SPAN_NAMES.has(name)) {
      if (this.env === 'test') {
        throw new TelemetryAttributeError(
          `Unknown telemetry operation "${op}". Add it to src/telemetry/catalog.ts.`,
        );
      }
      return fn(NOOP_SPAN);
    }
    const ctx = this.activeContext();
    const existing = ctx?.getValue(this.keys.operation) as
      RecordingSpan | undefined;
    // An ended operation span (background work outliving its operation) is
    // not reused: a new operation span starts as its child instead.
    if (
      existing &&
      !existing.ended &&
      ctx?.getValue(this.keys.suppress) !== true
    ) {
      if (existing.recording) {
        const input = safe(() => resolveAttrs(attrs));
        if (input) existing.set(input);
      }
      return fn(existing);
    }
    return this.start(
      name as TelemetrySpanName,
      () => ({ 'filevora.operation': op, ...resolveAttrs(attrs) }),
      fn,
      undefined,
      'operation',
    );
  }

  async serveSpan<T>(
    kind: TelemetryDeliveryKind,
    attrs: AttrSource,
    fn: (span: TelemetrySpan) => Promise<T> | T,
  ): Promise<T> {
    const ctx = this.activeContext();
    const existing = ctx?.getValue(this.keys.serve) as
      RecordingSpan | undefined;
    // Same reuse rule as operations: the HTTP handler's serve span is reused
    // by the service method it calls; an ended one never is.
    if (
      existing &&
      !existing.ended &&
      ctx?.getValue(this.keys.suppress) !== true
    ) {
      if (existing.recording) {
        const input = safe(() => resolveAttrs(attrs));
        if (input) existing.set(input);
      }
      return fn(existing);
    }
    return this.start(
      'filevora.delivery.serve',
      () => ({
        'filevora.operation': 'delivery.sign',
        'filevora.delivery.kind': kind,
        ...resolveAttrs(attrs),
      }),
      fn,
      undefined,
      'serve',
    );
  }

  step<T>(
    step: ProcessingStep,
    name: TelemetrySpanName,
    attrs: AttrSource,
    fn: (span: TelemetrySpan) => Promise<T> | T,
    opts?: TelemetrySpanOptions,
  ): Promise<T> {
    const tagged = STEP_TAGGED.has(name);
    return this.start(
      name,
      () => ({
        ...(tagged ? { 'filevora.processing.step': step } : {}),
        ...resolveAttrs(attrs),
      }),
      async (span) => {
        // Step metrics (D17) are timed around `fn` whether or not the span
        // records and also inside a suppressed scope (HLS segment PUTs): this
        // callback runs on the untraced path too.
        const started = this.metering ? performance.now() : undefined;
        // A step that reports a failure without throwing (a helper that
        // resolves `undefined` when FFmpeg fails) calls `span.fail()`.
        let failed = false;
        const tracked: TelemetrySpan = {
          get recording() {
            return span.recording;
          },
          set: (values) => span.set(values),
          event: (eventName, values) => span.event(eventName, values),
          fail: (error, options) => {
            failed = true;
            span.fail(error, options);
          },
        };
        let outcome: 'success' | 'error' | 'cancelled' = 'error';
        try {
          const result = await fn(tracked);
          outcome = failed ? 'error' : 'success';
          span.set({ 'filevora.outcome': outcome });
          return result;
        } catch (error) {
          // A cancelled step (aborted FFmpeg, HLS publish) is not a failure
          // (D15): `fail()` keeps the status UNSET for it, and the outcome
          // says `cancelled` so step metrics do not count it as an error.
          outcome =
            isFileSdkError(error) && error.code === 'CANCELLED'
              ? 'cancelled'
              : 'error';
          span.set({ 'filevora.outcome': outcome });
          throw error;
        } finally {
          if (started !== undefined) {
            this.recordStep(step, name, outcome, started);
          }
        }
      },
      opts,
    );
  }

  /**
   * `filevora.processing.step.duration`, plus
   * `filevora.storage.operation.duration` for S3 calls (which therefore count
   * in both histograms, as step `s3`).
   */
  private recordStep(
    step: ProcessingStep,
    name: TelemetrySpanName,
    outcome: 'success' | 'error' | 'cancelled',
    started: number,
  ): void {
    const seconds = (performance.now() - started) / 1000;
    this.record('filevora.processing.step.duration', seconds, {
      'filevora.processing.step': step,
      'filevora.outcome': outcome,
    });
    if (step === 'placeholder') {
      this.record('filevora.placeholder.duration', seconds, {
        'filevora.outcome': outcome,
      });
    }
    if (step === 's3' && name.startsWith(STORAGE_SPAN_PREFIX)) {
      this.record('filevora.storage.operation.duration', seconds, {
        'filevora.storage.operation': name.slice(STORAGE_SPAN_PREFIX.length),
        'filevora.outcome': outcome,
      });
    }
  }

  async suppressed<T>(fn: () => Promise<T> | T): Promise<T> {
    const parent = this.activeContext();
    // Already suppressed (HLS segments: HTTP route, then service): no new context.
    if (
      parent?.getValue(this.keys.suppress) === true &&
      parent.getValue(this.keys.telemetry) === this
    ) {
      return fn();
    }
    const ctx = safe(() =>
      parent
        ?.setValue(this.keys.suppress, true)
        .setValue(this.keys.telemetry, this),
    );
    return runWith(this.api, ctx, fn);
  }

  setHttpRoute(template: string): void {
    if (typeof template !== 'string' || template.length > 256) return;
    safe(() => {
      const ctx = this.api.context.active();
      if (ctx.getValue(this.keys.operation)) return;
      const span = this.api.trace.getSpan(ctx);
      if (!span?.isRecording()) return;
      // Only a SERVER span gets `http.route`. The API's `Span` has no kind;
      // SDK spans expose it, so a known non-SERVER kind (a host middleware
      // span, for example) is skipped. Spans without a kind are trusted.
      const kind = (span as { kind?: unknown }).kind;
      if (typeof kind === 'number' && kind !== this.api.SpanKind.SERVER) return;
      span.setAttribute('http.route', template);
    });
  }

  /**
   * The active Filevora span, unless it has ended or the active context is
   * suppressed: work inside `suppressed()` (the SSE setup's cursor check, the
   * polling loops) must not write attributes or events onto the span that
   * encloses the suppressed scope (found by the 05b harness:
   * `filevora.events.count` landed on `filevora.events.stream`).
   */
  private current(): RecordingSpan | undefined {
    const span = safe(() => {
      const ctx = this.api.context.active();
      if (ctx.getValue(this.keys.suppress) === true) return undefined;
      return ctx.getValue(this.keys.span) as RecordingSpan | undefined;
    });
    return span?.ended ? undefined : span;
  }

  setAttributes(attrs: AttrInput): void {
    this.current()?.set(attrs);
  }

  spanEvent(name: TelemetrySpanEventName, attrs: AttrInput): void {
    this.current()?.event(name, attrs);
  }

  injectCarrier(): Record<string, string> | undefined {
    const api = this.api;
    return safe(() => {
      const ctx = api.context.active();
      const injected: Record<string, string> = {};
      safe(() => api.propagation.inject(ctx, injected));
      // W3C trace context only. A registered propagator can add `baggage`
      // (the NodeSDK default does) or vendor headers: the carrier is stored
      // in Redis job data, so it keeps `traceparent` and `tracestate` and
      // nothing else (ADR 0037 D6).
      const carrier: Record<string, string> = {};
      const spanContext = api.trace.getSpanContext(ctx);
      const header =
        (typeof injected.traceparent === 'string' &&
          TRACEPARENT.test(injected.traceparent) &&
          injected.traceparent) ||
        (spanContext && w3cTraceparent(api, spanContext));
      if (!header) return undefined;
      carrier.traceparent = header;
      const state =
        typeof injected.tracestate === 'string'
          ? injected.tracestate
          : safe(() => spanContext?.traceState?.serialize());
      if (state && state.length <= MAX_TRACESTATE) carrier.tracestate = state;
      return carrier;
    });
  }

  traceparent(): string | undefined {
    const api = this.api;
    return safe(() => {
      const spanContext = api.trace.getSpanContext(api.context.active());
      return spanContext ? w3cTraceparent(api, spanContext) : undefined;
    });
  }

  get metering(): boolean {
    return this.metrics.ready();
  }

  count(metric: TelemetryMetricName, value: number, attrs: AttrInput): void {
    this.metrics.record('counter', metric, value, attrs);
  }

  record(metric: TelemetryMetricName, value: number, attrs: AttrInput): void {
    this.metrics.record('histogram', metric, value, attrs);
  }

  observeQueueDepth(read: () => Promise<Record<string, number>>): () => void {
    return this.metrics.observeQueueDepth(read);
  }
}

function w3cTraceparent(
  api: OtelApi,
  spanContext: SpanContext,
): string | undefined {
  if (!api.isSpanContextValid(spanContext)) return undefined;
  const flags = (spanContext.traceFlags & 0xff).toString(16).padStart(2, '0');
  return `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`;
}

const handles = new WeakMap<object, Telemetry>();

/**
 * Set once an enabled handle exists in this process. Until then the
 * module-level helpers return at once and never load `@opentelemetry/api`,
 * so a process with telemetry disabled never resolves the package.
 */
let activeHandles = false;

/** One handle per resolved config (D4). No-op when disabled or the API is absent. */
export function telemetryFor(config: {
  env: string;
  telemetry: ResolvedTelemetry;
}): Telemetry {
  const existing = handles.get(config);
  if (existing) return existing;
  const settings = config.telemetry as ResolvedTelemetry | undefined;
  const api = settings?.enabled ? loadOtelApi() : null;
  const handle =
    api && settings
      ? new OtelTelemetry(api, settings, config.env)
      : NOOP_TELEMETRY;
  if (handle !== NOOP_TELEMETRY) activeHandles = true;
  handles.set(config, handle);
  return handle;
}

/** The handle carried by the active context, so deep helpers need no parameter. */
export function currentTelemetry(): Telemetry {
  if (!activeHandles) return NOOP_TELEMETRY;
  const api = loadOtelApi();
  if (!api) return NOOP_TELEMETRY;
  const handle = safe(() =>
    api.context.active().getValue(contextKeys(api).telemetry),
  ) as Telemetry | undefined;
  return handle ?? NOOP_TELEMETRY;
}

/**
 * `currentTelemetry().step(...)` for deep helpers (FFmpeg, Sharp, S3, Gemini,
 * webhooks). With no enabled handle in the active context it calls `fn`
 * directly: no span, no extra promise, no attribute work.
 */
export function traceStep<T>(
  step: ProcessingStep,
  name: TelemetrySpanName,
  attrs: AttrSource,
  fn: (span: TelemetrySpan) => Promise<T>,
  opts?: TelemetrySpanOptions,
): Promise<T> {
  const tel = currentTelemetry();
  return tel.active ? tel.step(step, name, attrs, fn, opts) : fn(NOOP_SPAN);
}

/**
 * Span context from a W3C carrier: the registered propagator first, then a
 * minimal `traceparent` parse. All-zero ids give `null`.
 */
export function linkFromCarrier(
  carrier: Record<string, string> | undefined,
): TelemetrySpanContext | null {
  if (!activeHandles || !carrier || typeof carrier !== 'object') return null;
  const api = loadOtelApi();
  if (!api) return null;
  const extracted = safe(() => {
    const ctx = api.propagation.extract(api.ROOT_CONTEXT, carrier);
    const spanContext = api.trace.getSpanContext(ctx);
    return spanContext && api.isSpanContextValid(spanContext)
      ? spanContext
      : undefined;
  });
  if (extracted) return extracted;
  const header = carrier.traceparent;
  if (typeof header !== 'string') return null;
  const match = TRACEPARENT.exec(header.trim());
  if (!match) return null;
  const [, traceId, spanId, flags] = match as unknown as [
    string,
    string,
    string,
    string,
  ];
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return null;
  return {
    traceId,
    spanId,
    traceFlags: Number.parseInt(flags, 16),
    isRemote: true,
  };
}

/** What `filevora doctor` reports about OpenTelemetry in this process. */
export interface TelemetryDescription {
  apiInstalled: boolean;
  apiVersion: string | null;
  /** A tracer provider other than the API no-op (explicit option or global delegate). */
  tracerRegistered: boolean;
  /** A meter provider other than the API no-op (explicit option or global). */
  meterRegistered: boolean;
}

/** A tracer provider that only does the API's no-op (constructor-name heuristic, D17). */
function isNoopTracerProvider(provider: unknown): boolean {
  if (!provider || typeof provider !== 'object') return true;
  const name = (provider as { constructor?: { name?: unknown } }).constructor
    ?.name;
  return typeof name === 'string' && name.startsWith('Noop');
}

/**
 * Doctor view of OpenTelemetry (ADR 0037): whether the API resolves, its
 * version, and whether real providers are registered. Explicit providers in
 * `settings` win over the globals; the global tracer provider is the API's
 * `ProxyTracerProvider`, so its delegate is inspected. Loads the API only when
 * `settings.enabled`; never registers or starts anything except asking the
 * meter provider for the `filevora` meter, as the handle would.
 */
export function describeTelemetry(
  settings: ResolvedTelemetry | undefined,
): TelemetryDescription {
  const info = otelApiInfo();
  const description: TelemetryDescription = {
    apiInstalled: info.installed,
    apiVersion: info.version,
    tracerRegistered: false,
    meterRegistered: false,
  };
  if (!info.installed || !settings?.enabled) return description;
  const api = loadOtelApi();
  if (!api) return { ...description, apiInstalled: false, apiVersion: null };
  const tracerProvider =
    settings.tracerProvider ??
    safe(() => {
      const proxy = api.trace.getTracerProvider() as TracerProvider & {
        getDelegate?: () => unknown;
      };
      return proxy.getDelegate?.() ?? proxy;
    });
  description.tracerRegistered = !isNoopTracerProvider(tracerProvider);
  const meterProvider =
    settings.meterProvider ?? safe(() => api.metrics.getMeterProvider());
  const meter = safe(() =>
    meterProvider?.getMeter(TELEMETRY_SCOPE.name, TELEMETRY_SCOPE.version),
  );
  description.meterRegistered =
    meterProvider !== undefined && !isNoopMeter(api, meterProvider, meter);
  return description;
}

/**
 * Best-effort flush of the global tracer and meter providers before a worker
 * exits (D9). Never shuts providers down. Resolves within `timeoutMs`. A
 * no-op until an enabled handle exists in this process.
 */
export async function flushTelemetry(timeoutMs = 2000): Promise<void> {
  if (!activeHandles) return;
  const api = loadOtelApi();
  if (!api) return;
  const targets: unknown[] = [];
  safe(() => {
    const provider = api.trace.getTracerProvider() as TracerProvider & {
      getDelegate?: () => unknown;
    };
    targets.push(provider.getDelegate?.() ?? provider);
  });
  safe(() => targets.push(api.metrics.getMeterProvider()));
  const flushes = targets.map((target) => {
    const flush = (target as { forceFlush?: () => unknown } | null)?.forceFlush;
    if (typeof flush !== 'function') return Promise.resolve();
    try {
      return Promise.resolve(flush.call(target)).catch(() => undefined);
    } catch {
      return Promise.resolve();
    }
  });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });
  try {
    await Promise.race([Promise.allSettled(flushes), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
