import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  context,
  metrics,
  propagation,
  trace,
  type TextMapPropagator,
} from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  AggregationTemporality,
  MeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
} from '@opentelemetry/sdk-metrics';
import {
  SimpleSpanProcessor,
  type SpanExporter,
  type SpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import type { FilesOptions } from '../dist/config/schema.js';
import {
  hasFfmpeg,
  runAllFlows,
  startFlowStack,
  type FlowResult,
} from './telemetry-flows.ts';
import {
  installContextManager,
  memoryMetrics,
  memoryTracing,
  metricPoints,
} from './telemetry-helpers.ts';

/**
 * Step 05b: prompt tests 1 (API absent), 2 (API without SDK), and 12
 * (throwing providers), with the shared flow driver. Every run must answer
 * every step with the same HTTP status as a run with telemetry disabled.
 */

const hasRedis = Boolean(process.env.REDIS_URL);
const RUN = { skip: !hasRedis && 'needs REDIS_URL', timeout: 180_000 };
const here = path.dirname(fileURLToPath(import.meta.url));
const BLOCK = pathToFileURL(path.join(here, 'fixtures', 'block-otel.mjs')).href;
const CHILD = path.join(here, 'fixtures', 'telemetry-absent-flows.mjs');

type Steps = FlowResult['steps'];

/** Reset every global the API holds, so each run starts from a clean slate. */
function disableGlobals(): void {
  trace.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
}

async function flows(telemetry: FilesOptions['telemetry']): Promise<Steps> {
  const stack = await startFlowStack(telemetry);
  try {
    return (await runAllFlows(stack, { hls: hasFfmpeg })).steps;
  } finally {
    await stack.close();
  }
}

let baseline: Steps = [];

before(
  async () => {
    if (!hasRedis) return;
    // Test 4 of the plan: `enabled: false` with an SDK registered globally
    // records nothing, and gives the reference statuses.
    const restore = installContextManager();
    const tracing = memoryTracing();
    const meters = memoryMetrics();
    trace.setGlobalTracerProvider(tracing.provider);
    metrics.setGlobalMeterProvider(meters.provider);
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    try {
      baseline = await flows({ enabled: false });
      assert.deepEqual(
        tracing.spans().map((span) => span.name),
        [],
        'no Filevora span with telemetry disabled',
      );
      assert.deepEqual(metricPoints(await meters.collect()), []);
    } finally {
      restore();
      await tracing.shutdown();
      await meters.shutdown();
    }
  },
  { timeout: 180_000 },
);

test(
  'baseline: telemetry disabled with a global SDK runs every flow and records nothing',
  RUN,
  () => {
    assert.ok(baseline.length > 50, `steps: ${baseline.length}`);
  },
);

test(
  'prompt test 1: @opentelemetry/api unresolvable, every flow works and nothing is imported',
  RUN,
  async () => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (
        key.startsWith('FILEVORA_OTEL_') ||
        key === 'FILEVORA_TELEMETRY_SETUP'
      ) {
        delete env[key];
      }
    }
    delete env.NODE_OPTIONS;
    if (hasFfmpeg) env.FILEVORA_TEST_FLOWS_HLS = '1';
    const child = spawn(
      process.execPath,
      [
        '--import',
        BLOCK,
        '--experimental-strip-types',
        '--disable-warning=ExperimentalWarning',
        CHILD,
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 150_000);
      child.on('exit', (exit) => {
        clearTimeout(timer);
        resolve(exit);
      });
    });
    assert.equal(code, 0, `child failed:\n${stderr}\n${stdout}`);
    const line = stdout.split('\n').find((text) => text.startsWith('OK '));
    assert.ok(line, `OK line in ${stdout}`);
    assert.doesNotMatch(stderr, /opentelemetry/i);
    const { steps } = JSON.parse(line.slice(3)) as { steps: Steps };
    assert.deepEqual(steps, baseline);
  },
);

test(
  'prompt test 2: the API without an SDK is a no-op; results match telemetry disabled',
  RUN,
  async () => {
    disableGlobals();
    const steps = await flows({});
    assert.deepEqual(steps, baseline);
  },
);

// ---- Prompt test 12: throwing providers, propagator, exporter, processor ----

/** Calls per throwing hook: proves the failures were actually reached. */
const calls = new Map<string, number>();

function thrower(name: string): () => never {
  return () => {
    calls.set(name, (calls.get(name) ?? 0) + 1);
    throw new Error(`telemetry ${name} failure`);
  };
}

const throwingTracerProvider = {
  getTracer: () => ({
    startSpan: thrower('startSpan'),
    startActiveSpan: thrower('startActiveSpan'),
  }),
};

const throwingInstrument = {
  add: thrower('add'),
  record: thrower('record'),
  addCallback: thrower('addCallback'),
  removeCallback: thrower('removeCallback'),
};

const throwingMeterProvider = {
  getMeter: () => ({
    createCounter: () => throwingInstrument,
    createHistogram: () => throwingInstrument,
    createUpDownCounter: () => throwingInstrument,
    createGauge: () => throwingInstrument,
    createObservableGauge: thrower('createObservableGauge'),
    createObservableCounter: thrower('createObservableCounter'),
    createObservableUpDownCounter: thrower('createObservableUpDownCounter'),
    addBatchObservableCallback: thrower('addBatchObservableCallback'),
    removeBatchObservableCallback: thrower('removeBatchObservableCallback'),
  }),
};

const throwingPropagator: TextMapPropagator = {
  inject: thrower('inject'),
  extract: thrower('extract'),
  fields: () => ['traceparent'],
};

test(
  'prompt test 12: throwing tracer, meter, and propagator change no result',
  RUN,
  async () => {
    const restore = installContextManager();
    // Global too: the in-process worker reads the global providers.
    trace.setGlobalTracerProvider(throwingTracerProvider as never);
    metrics.setGlobalMeterProvider(throwingMeterProvider as never);
    propagation.setGlobalPropagator(throwingPropagator);
    try {
      calls.clear();
      const steps = await flows({
        tracerProvider: throwingTracerProvider,
        meterProvider: throwingMeterProvider,
      });
      assert.deepEqual(steps, baseline);
      for (const hook of [
        'startSpan',
        'add',
        'record',
        'createObservableGauge',
      ]) {
        assert.ok((calls.get(hook) ?? 0) > 0, `${hook} was called and threw`);
      }
    } finally {
      restore();
    }
  },
);

test(
  'prompt test 12: a throwing span exporter, span processor, and metric exporter change no result',
  RUN,
  async () => {
    const restore = installContextManager();
    const exporter: SpanExporter = {
      export: thrower('export'),
      shutdown: async () => {},
    };
    // `onStart` does not throw here: a throwing `onStart` makes the SDK's
    // `startSpan` throw, which the previous test covers, and no span would
    // ever reach `onEnd` or the exporter.
    const processor: SpanProcessor = {
      onStart: () => {},
      onEnd: thrower('onEnd'),
      forceFlush: async () => thrower('forceFlush')(),
      shutdown: async () => {},
    };
    const tracerProvider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter }), processor],
    });
    const metricExporter: PushMetricExporter = {
      export: thrower('metricExport'),
      forceFlush: async () => thrower('metricFlush')(),
      shutdown: async () => {},
      selectAggregationTemporality: () => AggregationTemporality.CUMULATIVE,
    };
    const meterProvider = new MeterProvider({
      readers: [
        new PeriodicExportingMetricReader({
          exporter: metricExporter,
          exportIntervalMillis: 100,
          exportTimeoutMillis: 50,
        }),
      ],
    });
    trace.setGlobalTracerProvider(tracerProvider);
    metrics.setGlobalMeterProvider(meterProvider);
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    try {
      calls.clear();
      const steps = await flows({ tracerProvider, meterProvider });
      assert.deepEqual(steps, baseline);
      for (const hook of ['onEnd', 'export', 'metricExport']) {
        assert.ok((calls.get(hook) ?? 0) > 0, `${hook} was called and threw`);
      }
    } finally {
      restore();
      await tracerProvider.shutdown().catch(() => undefined);
      await meterProvider.shutdown().catch(() => undefined);
    }
  },
);
