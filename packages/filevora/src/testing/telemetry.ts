import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail } from '../errors/error.js';
import { loadOtelApi } from '../telemetry/api.js';
import type {
  TelemetryMeterProvider,
  TelemetryTracerProvider,
} from '../telemetry/types.js';

/**
 * `captureTelemetry()` for `filevora/testing` (ADR 0037). The OpenTelemetry
 * SDK is never a dependency of Filevora: the SDK packages are resolved at
 * call time from `options.resolveFrom` (when set), then from
 * `process.cwd()` (as if required by a file there), then from Filevora's own
 * location. All types here are structural so the published declarations
 * never reference `@opentelemetry/*`.
 */

/** @experimental One finished span, as an exporter would send it (no resource). */
export interface CapturedSpan {
  name: string;
  kind: 'internal' | 'server' | 'client' | 'producer' | 'consumer';
  /** Instrumentation scope name (`filevora` for Filevora spans). */
  scope: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  links: Array<{
    traceId: string;
    spanId: string;
    attributes: Record<string, unknown>;
  }>;
  attributes: Record<string, unknown>;
  events: Array<{ name: string; attributes: Record<string, unknown> }>;
  status: { code: 'unset' | 'ok' | 'error'; message?: string };
}

/** @experimental One metric data point: a number (counter, gauge) or a histogram summary. */
export interface CapturedMetricPoint {
  attributes: Record<string, unknown>;
  value: number | { count: number; sum: number };
}

/** @experimental One metric with every point recorded since the last `reset()`. */
export interface CapturedMetric {
  name: string;
  unit: string;
  /** Instrumentation scope name (`filevora` for Filevora metrics). */
  scope: string;
  points: CapturedMetricPoint[];
}

/** @experimental Options of `captureTelemetry()`. */
export interface CaptureTelemetryOptions {
  /**
   * Also register the providers (and a W3C trace-context propagator, when
   * `@opentelemetry/core` resolves) as the OpenTelemetry globals, so code that
   * uses the global providers (an in-process `runWorker`, host
   * instrumentation) is captured too. `stop()` restores the previous globals.
   */
  global?: boolean;
  /**
   * Where the OpenTelemetry SDK packages are resolved from first: a
   * directory, a file path, or a `file:` URL such as `import.meta.url` of the
   * test file. Use it when the test runner's working directory is not the
   * package that lists the SDK as dev dependencies (a monorepo root).
   * Default: `process.cwd()`. Filevora's own location is the last fallback.
   */
  resolveFrom?: string | URL;
}

/** @experimental In-memory spans and metrics for one test. */
export interface CapturedTelemetry {
  /** Pass as `telemetry.tracerProvider`. */
  tracerProvider: TelemetryTracerProvider;
  /** Pass as `telemetry.meterProvider`. */
  meterProvider: TelemetryMeterProvider;
  /** Finished spans since the last `reset()`, in end order. */
  spans(): CapturedSpan[];
  /** Names of `spans()`. */
  spanNames(): string[];
  /** Collects first, then returns every metric with points since the last `reset()`. */
  metrics(): Promise<CapturedMetric[]>;
  /**
   * Forget captured spans and metric points. The returned promise settles
   * once recorded metric points are discarded; `metrics()` waits for it.
   */
  reset(): Promise<void>;
  /** Shut the providers down and undo what `captureTelemetry()` installed. */
  stop(): Promise<void>;
}

const TRACE_SDKS = [
  // SDK 3.x; `sdk-trace-base` (SDK 2.x) is accepted as well.
  '@opentelemetry/sdk-trace',
  '@opentelemetry/sdk-trace-base',
] as const;
const METRICS_SDK = '@opentelemetry/sdk-metrics';
const CONTEXT_SDK = '@opentelemetry/context-async-hooks';
const CORE_SDK = '@opentelemetry/core';

const MISSING =
  'captureTelemetry() needs @opentelemetry/api, @opentelemetry/sdk-trace (or @opentelemetry/sdk-trace-base), @opentelemetry/sdk-metrics and @opentelemetry/context-async-hooks as dev dependencies. They are resolved from the resolveFrom option, then from the current working directory; pass resolveFrom: import.meta.url when the tests run from another directory';

const SPAN_KINDS = [
  'internal',
  'server',
  'client',
  'producer',
  'consumer',
] as const;
const STATUS_CODES = ['unset', 'ok', 'error'] as const;
const DELTA = 0;
const GAUGE_POINTS = 2;

type Library = Record<string, unknown>;

/** A `createRequire` base for `resolveFrom`: a file as is, a directory as a file in it. */
function requireBase(from: string | URL): string {
  const file =
    from instanceof URL || from.startsWith('file:')
      ? fileURLToPath(from)
      : path.resolve(from);
  try {
    if (statSync(file).isDirectory()) return path.join(file, 'package.json');
  } catch {
    // Not on disk: resolve as if it were a file at that path.
  }
  return file;
}

/**
 * The first of `names` that resolves, trying every name from `resolveFrom`,
 * then from the host project, then from Filevora, so the host's own copy
 * wins over a newer package name that only Filevora's tree has.
 */
function loadSdk(
  names: readonly string[],
  resolveFrom: string | URL | undefined,
): { name: string; lib: Library } | undefined {
  const bases = [
    ...(resolveFrom ? [requireBase(resolveFrom)] : []),
    path.join(process.cwd(), 'package.json'),
    fileURLToPath(import.meta.url),
  ];
  for (const base of bases) {
    const load = createRequire(base);
    for (const name of names) {
      try {
        return { name, lib: load(name) as Library };
      } catch {
        // Not resolvable from this base; try the next name or base.
      }
    }
  }
  return undefined;
}

function missing(): never {
  throw fail('INVALID_CONFIG', { message: MISSING });
}

type Ctor = new (...args: never[]) => unknown;

function ctor(lib: Library | undefined, ...names: string[]): Ctor {
  for (const name of names) {
    const value = lib?.[name];
    if (typeof value === 'function') return value as Ctor;
  }
  return missing();
}

interface SpanContextLike {
  traceId: string;
  spanId: string;
}

interface ReadableSpanLike {
  name: string;
  kind: number;
  spanContext(): SpanContextLike;
  parentSpanContext?: SpanContextLike;
  parentSpanId?: string;
  instrumentationScope?: { name: string };
  instrumentationLibrary?: { name: string };
  links: Array<{ context: SpanContextLike; attributes?: object }>;
  attributes: object;
  events: Array<{ name: string; attributes?: object }>;
  status: { code: number; message?: string };
}

interface SpanExporterLike {
  getFinishedSpans(): ReadableSpanLike[];
  reset(): void;
}

interface ProviderLike {
  shutdown(): Promise<void>;
}

interface MetricDataLike {
  descriptor: { name: string; unit: string };
  dataPointType: number;
  dataPoints: Array<{
    attributes: object;
    value: number | { count?: number; sum?: number };
  }>;
}

interface CollectionLike {
  resourceMetrics: {
    scopeMetrics: Array<{
      scope: { name: string };
      metrics: MetricDataLike[];
    }>;
  };
}

interface ReaderLike {
  collect(): Promise<CollectionLike>;
}

function toSpan(span: ReadableSpanLike): CapturedSpan {
  const context = span.spanContext();
  const parent = span.parentSpanContext?.spanId ?? span.parentSpanId;
  return {
    name: span.name,
    kind: SPAN_KINDS[span.kind] ?? 'internal',
    scope:
      span.instrumentationScope?.name ??
      span.instrumentationLibrary?.name ??
      '',
    traceId: context.traceId,
    spanId: context.spanId,
    ...(parent ? { parentSpanId: parent } : {}),
    links: span.links.map((link) => ({
      traceId: link.context.traceId,
      spanId: link.context.spanId,
      attributes: { ...link.attributes },
    })),
    attributes: { ...span.attributes },
    events: span.events.map((event) => ({
      name: event.name,
      attributes: { ...event.attributes },
    })),
    status: {
      code: STATUS_CODES[span.status.code] ?? 'unset',
      ...(span.status.message ? { message: span.status.message } : {}),
    },
  };
}

/** Points accumulated across delta collections, keyed by metric then by attributes. */
class MetricStore {
  private readonly metrics = new Map<
    string,
    { metric: CapturedMetric; points: Map<string, CapturedMetricPoint> }
  >();

  add(collection: CollectionLike): void {
    for (const scope of collection.resourceMetrics.scopeMetrics) {
      for (const data of scope.metrics) {
        const key = `${scope.scope.name}\u0000${data.descriptor.name}`;
        let entry = this.metrics.get(key);
        if (!entry) {
          entry = {
            metric: {
              name: data.descriptor.name,
              unit: data.descriptor.unit,
              scope: scope.scope.name,
              points: [],
            },
            points: new Map(),
          };
          this.metrics.set(key, entry);
        }
        for (const point of data.dataPoints) {
          const attributes = { ...point.attributes } as Record<string, unknown>;
          const id = JSON.stringify(Object.entries(attributes).sort());
          const previous = entry.points.get(id);
          entry.points.set(id, {
            attributes,
            value: merged(
              previous?.value,
              point.value,
              data.dataPointType === GAUGE_POINTS,
            ),
          });
        }
      }
    }
  }

  snapshot(): CapturedMetric[] {
    return [...this.metrics.values()]
      .filter((entry) => entry.points.size > 0)
      .map((entry) => ({
        ...entry.metric,
        points: [...entry.points.values()].map((point) => ({
          attributes: { ...point.attributes },
          value:
            typeof point.value === 'number' ? point.value : { ...point.value },
        })),
      }));
  }

  clear(): void {
    this.metrics.clear();
  }
}

function merged(
  previous: CapturedMetricPoint['value'] | undefined,
  next: number | { count?: number; sum?: number },
  gauge: boolean,
): CapturedMetricPoint['value'] {
  if (typeof next === 'number') {
    return gauge || typeof previous !== 'number' ? next : previous + next;
  }
  const count = next.count ?? 0;
  const sum = next.sum ?? 0;
  if (!previous || typeof previous === 'number') return { count, sum };
  return { count: previous.count + count, sum: previous.sum + sum };
}

/** Whether the registered context manager keeps a value across an `await`. */
async function contextPropagates(
  api: NonNullable<ReturnType<typeof loadOtelApi>>,
): Promise<boolean> {
  const key = api.createContextKey('filevora.captureTelemetry.probe');
  return api.context.with(
    api.context.active().setValue(key, true),
    async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return api.context.active().getValue(key) === true;
    },
  );
}

function realOrUndefined<T>(value: T): T | undefined {
  const name = (value as { constructor?: { name?: unknown } } | null)
    ?.constructor?.name;
  return value && !(typeof name === 'string' && name.startsWith('Noop'))
    ? value
    : undefined;
}

/**
 * @experimental Capture Filevora spans and metrics in memory (tests only).
 * Requires `@opentelemetry/api`, `@opentelemetry/sdk-trace` (SDK 3.x, or
 * `@opentelemetry/sdk-trace-base` from SDK 2.x), `@opentelemetry/sdk-metrics`
 * and `@opentelemetry/context-async-hooks` as dev dependencies of the test
 * project; throws `INVALID_CONFIG` naming them when they do not resolve.
 * They are resolved from `options.resolveFrom`, then from `process.cwd()`,
 * then from Filevora's own location.
 *
 * ```ts
 * import { captureTelemetry, createTestFiles, samplePng, uploadBytes } from 'filevora/testing';
 *
 * const tel = await captureTelemetry();
 * const harness = await createTestFiles({
 *   telemetry: { tracerProvider: tel.tracerProvider, meterProvider: tel.meterProvider },
 * });
 * try {
 *   await uploadBytes(harness, samplePng(), 'pixel.png', 'image/png');
 *   assert.ok(tel.spanNames().includes('filevora.upload.complete'));
 *   const metrics = await tel.metrics();
 *   assert.ok(metrics.some((metric) => metric.name === 'filevora.upload.count'));
 * } finally {
 *   await harness.close();
 *   await tel.stop();
 * }
 * ```
 *
 * Installs an AsyncLocalStorage context manager only when none propagates
 * context, and registers globals only with `{ global: true }`. `stop()`
 * undoes both. Spans and metrics of other instrumentation scopes that use
 * these providers are captured too: filter on `scope === 'filevora'`.
 */
export async function captureTelemetry(
  options: CaptureTelemetryOptions = {},
): Promise<CapturedTelemetry> {
  const api = loadOtelApi();
  if (!api) missing();
  const load = (name: string) => loadSdk([name], options.resolveFrom)?.lib;
  const trace = loadSdk(TRACE_SDKS, options.resolveFrom);
  const traceName = trace?.name;
  const traceLib = trace?.lib;
  const metricsLib = load(METRICS_SDK);
  if (!traceLib || !metricsLib) missing();
  // Resolve everything before constructing anything, so a missing package
  // leaves no provider or context manager behind.
  const Manager = (await contextPropagates(api))
    ? undefined
    : (ctor(load(CONTEXT_SDK), 'AsyncLocalStorageContextManager') as new () => {
        enable(): unknown;
        disable(): unknown;
      });

  const Exporter = ctor(traceLib, 'InMemorySpanExporter') as new () => unknown;
  const Processor = ctor(traceLib, 'SimpleSpanProcessor') as new (
    arg: unknown,
  ) => unknown;
  const Tracing = ctor(
    traceLib,
    'TracerProvider',
    'BasicTracerProvider',
  ) as new (options: unknown) => unknown;
  const Meters = ctor(metricsLib, 'MeterProvider') as new (
    options: unknown,
  ) => unknown;
  const ReaderBase = ctor(metricsLib, 'MetricReader') as new (options: {
    aggregationTemporalitySelector: () => number;
  }) => ReaderLike;

  const exporter = new Exporter() as SpanExporterLike;
  // SDK 3.x takes `{ exporter }`, SDK 2.x the exporter itself.
  const processor = new Processor(
    traceName === '@opentelemetry/sdk-trace' ? { exporter } : exporter,
  );
  const tracerProvider = new Tracing({
    spanProcessors: [processor],
  }) as TelemetryTracerProvider & ProviderLike;

  class OnDemandReader extends ReaderBase {
    constructor() {
      super({ aggregationTemporalitySelector: () => DELTA });
    }
    protected async onForceFlush(): Promise<void> {}
    protected async onShutdown(): Promise<void> {}
  }
  const reader = new OnDemandReader();
  const meterProvider = new Meters({
    readers: [reader],
  }) as TelemetryMeterProvider & ProviderLike;

  const undo: Array<() => void> = [];
  if (Manager) {
    const manager = new Manager();
    manager.enable();
    if (api.context.setGlobalContextManager(manager as never)) {
      undo.push(() => {
        manager.disable();
        api.context.disable();
      });
    } else {
      manager.disable();
    }
  }

  if (options.global) {
    // Only a registered global counts as previous state: when nothing is
    // registered, `getTracerProvider()` returns this API copy's own proxy,
    // which may still hold a delegate from an earlier registration.
    let previousTracer: unknown;
    if (!api.trace.setGlobalTracerProvider(tracerProvider as never)) {
      const proxy = api.trace.getTracerProvider() as {
        getDelegate?: () => unknown;
      };
      previousTracer = realOrUndefined(proxy.getDelegate?.() ?? proxy);
      api.trace.disable();
      api.trace.setGlobalTracerProvider(tracerProvider as never);
    }
    const previousMeter = realOrUndefined(api.metrics.getMeterProvider());
    const previousPropagator = realOrUndefined(
      (
        api.propagation as unknown as { _getGlobalPropagator?: () => unknown }
      )._getGlobalPropagator?.(),
    );
    if (previousMeter) api.metrics.disable();
    api.metrics.setGlobalMeterProvider(meterProvider as never);
    const Propagator = load(CORE_SDK)?.W3CTraceContextPropagator;
    const installPropagator = typeof Propagator === 'function';
    if (installPropagator) {
      if (previousPropagator) api.propagation.disable();
      api.propagation.setGlobalPropagator(
        new (Propagator as new () => never)(),
      );
    }
    undo.push(() => {
      api.trace.disable();
      if (previousTracer) {
        api.trace.setGlobalTracerProvider(previousTracer as never);
      }
      api.metrics.disable();
      if (previousMeter) api.metrics.setGlobalMeterProvider(previousMeter);
      if (installPropagator) {
        api.propagation.disable();
        if (previousPropagator) {
          api.propagation.setGlobalPropagator(previousPropagator as never);
        }
      }
    });
  }

  const store = new MetricStore();
  let pending: Promise<void> = Promise.resolve();
  const queue = (work: () => Promise<void>): Promise<void> => {
    pending = pending.then(work, work);
    return pending;
  };
  let stopped = false;

  return {
    tracerProvider,
    meterProvider,
    spans: () => exporter.getFinishedSpans().map(toSpan),
    spanNames: () => exporter.getFinishedSpans().map((span) => span.name),
    async metrics() {
      await queue(async () => {
        if (!stopped) store.add(await reader.collect());
      });
      return store.snapshot();
    },
    reset() {
      exporter.reset();
      return queue(async () => {
        if (!stopped) await reader.collect();
        store.clear();
      });
    },
    async stop() {
      if (stopped) return;
      await pending.catch(() => undefined);
      stopped = true;
      for (const step of undo.reverse()) step();
      await Promise.allSettled([
        tracerProvider.shutdown(),
        meterProvider.shutdown(),
      ]);
    },
  };
}
