// Test-only OpenTelemetry setup module (ADR 0037 D9), the shape a host's
// `otel-setup.mjs` has. Loaded by `filevora worker --telemetry-setup`,
// FILEVORA_TELEMETRY_SETUP, or the embedded worker child's `--import`.
// Every finished span becomes one JSON line in FILEVORA_TEST_OTEL_FILE.
// Writes are synchronous so a crash still leaves the lines on disk.
// FILEVORA_TEST_OTEL_BATCH=1 buffers spans in a BatchSpanProcessor that never
// exports on its own (10 min delay): lines then appear only when Filevora
// flushes the provider before the worker exits.
import { appendFileSync } from 'node:fs';
import process from 'node:process';
import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';

const target = process.env.FILEVORA_TEST_OTEL_FILE;
if (!target) throw new Error('FILEVORA_TEST_OTEL_FILE is not set');

const SUCCESS = 0;

const exporter = {
  export(spans, done) {
    for (const span of spans) {
      const line = {
        name: span.name,
        kind: span.kind,
        traceId: span.spanContext().traceId,
        spanId: span.spanContext().spanId,
        parentSpanId: span.parentSpanContext?.spanId,
        links: span.links.map((link) => ({
          traceId: link.context.traceId,
          spanId: link.context.spanId,
          attributes: link.attributes ?? {},
        })),
        attributes: span.attributes,
        status: span.status,
        events: span.events.map((event) => ({
          name: event.name,
          attributes: event.attributes ?? {},
        })),
      };
      appendFileSync(target, `${JSON.stringify(line)}\n`);
    }
    done({ code: SUCCESS });
  },
  shutdown: () => Promise.resolve(),
  forceFlush: () => Promise.resolve(),
};

const processor =
  process.env.FILEVORA_TEST_OTEL_BATCH === '1'
    ? new BatchSpanProcessor({
        exporter,
        scheduledDelayMillis: 600_000,
        maxExportBatchSize: 10_000,
        maxQueueSize: 10_000,
      })
    : new SimpleSpanProcessor({ exporter });
const provider = new TracerProvider({ spanProcessors: [processor] });
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
propagation.setGlobalPropagator(new W3CTraceContextPropagator());
trace.setGlobalTracerProvider(provider);
