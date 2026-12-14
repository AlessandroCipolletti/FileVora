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
