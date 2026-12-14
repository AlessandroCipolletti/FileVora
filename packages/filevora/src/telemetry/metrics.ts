import type {
  Counter,
  Histogram,
  Meter,
  MeterProvider,
  ObservableCallback,
  ObservableGauge,
} from '@opentelemetry/api';
import type { OtelApi } from './api.js';
import {
  type AttrInput,
  metricAttributes,
  TelemetryAttributeError,
} from './attributes.js';
import {
  TELEMETRY_METRICS,
  TELEMETRY_SCOPE,
  type TelemetryMetricName,
} from './catalog.js';
import type { ResolvedTelemetry } from './types.js';

/**
 * Metric instruments for one telemetry handle (ADR 0037, D17). Instruments are
 * created on first use per metric name. While the resolved meter provider is
 * the API's no-op, nothing is cached and the next call checks the provider
 * again, so a host that registers its SDK after `createFiles` still gets
 * metrics. Documented in `docs/observability.md` (07a).
 */

type MetricSpec = (typeof TELEMETRY_METRICS)[number];

const SPECS = new Map<string, MetricSpec>(
  TELEMETRY_METRICS.map((spec) => [spec.name, spec]),
);

/** Attribute keys each metric may carry: its catalog list plus the opt-in tenant. */
const ALLOWED = new Map<string, ReadonlySet<string>>(
  TELEMETRY_METRICS.map((spec) => [
    spec.name,
    new Set([...spec.attributes, 'filevora.tenant.id']),
  ]),
);

/** `filevora.queue.depth` is refreshed from Redis at most this often (D17). */
export const QUEUE_DEPTH_REFRESH_MS = 15_000;

/** Queue states reported by `filevora.queue.depth` (`waiting` includes prioritized). */
const QUEUE_STATES = ['waiting', 'active', 'delayed', 'failed'] as const;

type Instrument = Counter | Histogram;

function safe<T>(call: () => T): T | undefined {
  try {
    return call();
  } catch (error) {
    if (error instanceof TelemetryAttributeError) throw error;
    return undefined;
  }
}

/**
 * A provider or meter that only does the API's no-op. The API exposes no
 * no-op meter provider singleton (only `createNoopMeter()`), so the meter is
 * compared with that singleton and, for other no-op implementations, the
 * constructor name is checked (`Noop…`).
 */
export function isNoopMeter(
  api: OtelApi,
  provider: unknown,
  meter: unknown,
): boolean {
  if (!meter || typeof meter !== 'object') return true;
  if (meter === safe(() => api.createNoopMeter())) return true;
  const name = (value: unknown) =>
    (value as { constructor?: { name?: unknown } } | null)?.constructor?.name;
  const providerName = name(provider);
  const meterName = name(meter);
  return (
    (typeof providerName === 'string' && providerName.startsWith('Noop')) ||
    (typeof meterName === 'string' && meterName.startsWith('Noop'))
  );
}

export class MetricInstruments {
  private readonly api: OtelApi;
  private readonly settings: ResolvedTelemetry;
  private readonly env: string;
  private meter: Meter | undefined;
  /** The provider last seen as a no-op: skipped until a different one is registered. */
  private noopProvider: unknown;
  private readonly instruments = new Map<string, Instrument>();
  private gauge: ObservableGauge | undefined;

  constructor(api: OtelApi, settings: ResolvedTelemetry, env: string) {
    this.api = api;
    this.settings = settings;
    this.env = env;
  }

  /**
   * The meter, or `undefined` while only the API's no-op is registered. With
   * no SDK the cost per call is one global lookup and one identity check.
   */
  private resolveMeter(): Meter | undefined {
    if (this.meter) return this.meter;
    const provider = (this.settings.meterProvider ??
      safe(() => this.api.metrics.getMeterProvider())) as
      MeterProvider | undefined;
    if (!provider || provider === this.noopProvider) return undefined;
    const meter = safe(() =>
      provider.getMeter(TELEMETRY_SCOPE.name, TELEMETRY_SCOPE.version),
    );
    if (isNoopMeter(this.api, provider, meter)) {
      this.noopProvider = provider;
      return undefined;
    }
    this.meter = meter;
    return meter;
  }

  /** Whether a real meter is registered (see `resolveMeter`). */
  ready(): boolean {
    return this.resolveMeter() !== undefined;
  }

  private instrument(meter: Meter, spec: MetricSpec): Instrument | undefined {
    const cached = this.instruments.get(spec.name);
    if (cached) return cached;
    const created = safe(() =>
      spec.instrument === 'counter'
        ? meter.createCounter(spec.name, {
            unit: spec.unit,
            description: spec.description,
          })
        : spec.instrument === 'histogram'
          ? meter.createHistogram(spec.name, {
              unit: spec.unit,
              description: spec.description,
              ...(spec.buckets
                ? { advice: { explicitBucketBoundaries: [...spec.buckets] } }
                : {}),
            })
          : undefined,
    );
    if (created) this.instruments.set(spec.name, created);
    return created;
  }

  /** Point attributes: the metric's catalog list only, after the allowlist and gates. */
  private attributes(
    metric: TelemetryMetricName,
    attrs: AttrInput,
  ): Record<string, string | number | boolean> | undefined {
    const allowed = ALLOWED.get(metric);
    let input: AttrInput = attrs;
    for (const key of Object.keys(attrs)) {
      if (allowed?.has(key)) continue;
      const value = attrs[key as keyof AttrInput];
      if (value === undefined || value === null) continue;
      if (this.env === 'test') {
        throw new TelemetryAttributeError(
          `Attribute "${key}" is not declared for metric "${metric}" in src/telemetry/catalog.ts.`,
        );
      }
      if (input === attrs) input = { ...attrs };
      delete input[key as keyof AttrInput];
    }
    return safe(() => metricAttributes(input, this.settings, this.env));
  }

  record(
    kind: 'counter' | 'histogram',
    metric: TelemetryMetricName,
    value: number,
    attrs: AttrInput,
  ): void {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      return;
    }
    const spec = SPECS.get(metric);
    if (!spec || spec.instrument !== kind) {
      if (this.env === 'test') {
        throw new TelemetryAttributeError(
          `Metric "${metric}" is not a ${kind} in src/telemetry/catalog.ts.`,
        );
      }
      return;
    }
    const meter = this.resolveMeter();
    if (!meter) return;
    const instrument = this.instrument(meter, spec);
    if (!instrument) return;
    const points = this.attributes(metric, attrs);
    safe(() =>
      kind === 'counter'
        ? (instrument as Counter).add(value, points)
        : (instrument as Histogram).record(value, points),
    );
  }

  /**
   * Register a `filevora.queue.depth` callback (worker processes only, D17).
   * The callback is synchronous and reports the last counts read; it starts
   * a new read when the cached one is older than 15 s. Returns the function
   * that removes the callback.
   */
  observeQueueDepth(read: () => Promise<Record<string, number>>): () => void {
    const meter = this.resolveMeter();
    if (!meter) return () => undefined;
    const spec = SPECS.get('filevora.queue.depth');
    if (!spec) return () => undefined;
    this.gauge ??= safe(() =>
      meter.createObservableGauge(spec.name, {
        unit: spec.unit,
        description: spec.description,
      }),
    );
    const gauge = this.gauge;
    if (!gauge) return () => undefined;
    let counts: Record<string, number> | undefined;
    let readAt = 0;
    let reading = false;
    let removed = false;
    const refresh = () => {
      if (reading || removed) return;
      reading = true;
      readAt = Date.now();
      let pending: Promise<Record<string, number>>;
      try {
        pending = Promise.resolve(read());
      } catch {
        reading = false;
        return;
      }
      pending.then(
        (next) => {
          reading = false;
          if (next && typeof next === 'object') counts = next;
        },
        () => {
          reading = false;
        },
      );
    };
    const callback: ObservableCallback = (result) => {
      if (Date.now() - readAt >= QUEUE_DEPTH_REFRESH_MS) refresh();
      if (!counts) return;
      const snapshot = counts;
      for (const state of QUEUE_STATES) {
        const value =
          state === 'waiting'
            ? (snapshot.waiting ?? 0) + (snapshot.prioritized ?? 0)
            : (snapshot[state] ?? 0);
        if (!Number.isFinite(value)) continue;
        const points = this.attributes('filevora.queue.depth', {
          'filevora.queue.state': state,
        });
        safe(() => result.observe(value, points));
      }
    };
    // First read right away, so the first collection already has counts.
    refresh();
    safe(() => gauge.addCallback(callback));
    return () => {
      if (removed) return;
      removed = true;
      safe(() => gauge.removeCallback(callback));
    };
  }
}
