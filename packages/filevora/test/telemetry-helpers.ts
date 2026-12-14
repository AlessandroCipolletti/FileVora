import { context, metrics, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  type CollectionResult,
  MeterProvider,
  MetricReader,
} from '@opentelemetry/sdk-metrics';
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';

/**
 * In-memory OpenTelemetry SDK pieces for tests (SDK 3.x: `@opentelemetry/sdk-trace`
 * replaces the deprecated `sdk-trace-base` / `sdk-trace-node`). Later steps reuse these.
 */

export interface MemoryTracing {
  provider: TracerProvider;
  exporter: InMemorySpanExporter;
  spans(): ReadableSpan[];
  reset(): void;
  shutdown(): Promise<void>;
}

/** A tracer provider that keeps finished spans in memory. Not registered globally. */
export function memoryTracing(): MemoryTracing {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  return {
    provider,
    exporter,
    spans: () => exporter.getFinishedSpans(),
    reset: () => exporter.reset(),
    shutdown: () => provider.shutdown(),
  };
}

class CollectingReader extends MetricReader {
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}

export interface MemoryMetrics {
  provider: MeterProvider;
  collect(): Promise<CollectionResult>;
  /** Names of every metric with at least one data point. */
  names(): Promise<string[]>;
  shutdown(): Promise<void>;
}

/** A meter provider read on demand. Not registered globally. */
export function memoryMetrics(): MemoryMetrics {
  const reader = new CollectingReader();
  const provider = new MeterProvider({ readers: [reader] });
  return {
    provider,
    collect: () => reader.collect(),
    async names() {
      const { resourceMetrics } = await reader.collect();
      return resourceMetrics.scopeMetrics.flatMap((scope) =>
        scope.metrics
          .filter((metric) => metric.dataPoints.length > 0)
          .map((metric) => metric.descriptor.name),
      );
    },
    shutdown: () => provider.shutdown(),
  };
}

/** One exported metric data point (Filevora scope only). */
export interface MetricPoint {
  name: string;
  unit: string;
  attributes: Record<string, unknown>;
}

/** Every data point of the Filevora meter scope in a collection. */
export function metricPoints(result: CollectionResult): MetricPoint[] {
  const points: MetricPoint[] = [];
  for (const scope of result.resourceMetrics.scopeMetrics) {
    if (scope.scope.name !== 'filevora') continue;
    for (const metric of scope.metrics) {
      for (const point of metric.dataPoints) {
        points.push({
          name: metric.descriptor.name,
          unit: metric.descriptor.unit,
          attributes: { ...point.attributes },
        });
      }
    }
  }
  return points;
}

/** Exported names and keys (step 05b catalog coverage; step 06 manifest test). */
export interface EmittedNames {
  spans: string[];
  spanEvents: string[];
  spanAttributes: string[];
  metrics: string[];
  metricAttributes: string[];
}

/**
 * Distinct span names, span event names, span/event/link attribute keys,
 * metric names, and metric attribute keys that were exported. The OTel
 * `exception` event and its `exception.*` keys are reported as is.
 */
export function collectEmittedNames(
  spans: readonly ReadableSpan[],
  points: readonly MetricPoint[],
): EmittedNames {
  const sorted = (values: Iterable<string>) => [...new Set(values)].sort();
  return {
    spans: sorted(spans.map((span) => span.name)),
    spanEvents: sorted(
      spans.flatMap((span) => span.events.map((event) => event.name)),
    ),
    spanAttributes: sorted(
      spans.flatMap((span) => [
        ...Object.keys(span.attributes),
        ...span.events.flatMap((event) => Object.keys(event.attributes ?? {})),
        ...span.links.flatMap((link) => Object.keys(link.attributes ?? {})),
      ]),
    ),
    metrics: sorted(points.map((point) => point.name)),
    metricAttributes: sorted(
      points.flatMap((point) => Object.keys(point.attributes)),
    ),
  };
}

/**
 * Install an AsyncLocalStorage context manager for the test file. Returns a
 * function that disables it and restores the API's global state.
 */
export function installContextManager(): () => void {
  const manager = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(manager);
  return () => {
    manager.disable();
    context.disable();
    trace.disable();
    metrics.disable();
    propagation.disable();
  };
}
