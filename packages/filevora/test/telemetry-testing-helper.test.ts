import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  context,
  createContextKey,
  metrics,
  propagation,
  trace,
  type TracerProvider,
} from '@opentelemetry/api';
import {
  captureTelemetry,
  createTestFiles,
  samplePng,
  uploadBytes,
  type CapturedMetric,
} from '../dist/testing/index.js';
import { TEST_REDIS_URL } from './local-stack.ts';
import {
  installContextManager,
  memoryMetrics,
  memoryTracing,
} from './telemetry-helpers.ts';

/**
 * Step 06: `captureTelemetry()` from `filevora/testing`. The SDK packages are
 * resolved at call time (here: this package's dev dependencies).
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const BLOCK = pathToFileURL(path.join(here, 'fixtures', 'block-otel.mjs')).href;
const TESTING = pathToFileURL(
  path.join(here, '..', 'dist', 'testing', 'index.js'),
).href;

afterEach(() => {
  trace.disable();
  metrics.disable();
  context.disable();
});

/** Whether the global context manager keeps a value across an `await`. */
async function contextPropagates(): Promise<boolean> {
  const key = createContextKey('test.probe');
  return context.with(context.active().setValue(key, 1), async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    return context.active().getValue(key) === 1;
  });
}

function total(list: CapturedMetric[], name: string): number {
  const metric = list.find((item) => item.name === name);
  return (metric?.points ?? []).reduce(
    (sum, point) =>
      sum + (typeof point.value === 'number' ? point.value : point.value.count),
    0,
  );
}

test('captures upload spans and metrics; reset() empties; stop() removes the context manager it installed', async () => {
  assert.equal(await contextPropagates(), false);
  const tel = await captureTelemetry();
  assert.equal(await contextPropagates(), true);
  const harness = await createTestFiles({
    queue: { redisUrl: TEST_REDIS_URL },
    telemetry: {
      tracerProvider: tel.tracerProvider,
      meterProvider: tel.meterProvider,
    },
  });
  try {
    await uploadBytes(harness, samplePng(), 'pixel.png', 'image/png');
    const names = tel.spanNames();
    assert.ok(names.includes('filevora.upload.complete'), names.join(', '));
    const complete = tel
      .spans()
      .find((span) => span.name === 'filevora.upload.complete');
    assert.ok(complete);
    assert.equal(complete.kind, 'internal');
    assert.equal(complete.scope, 'filevora');
    assert.equal(complete.status.code, 'unset');
    assert.equal(complete.attributes['filevora.operation'], 'upload.complete');
    assert.match(complete.traceId, /^[0-9a-f]{32}$/);
    const children = tel
      .spans()
      .filter((span) => span.parentSpanId === complete.spanId);
    assert.ok(children.length > 0, 'child spans point at their parent');
    assert.ok(children.every((span) => span.traceId === complete.traceId));

    const first = await tel.metrics();
    assert.equal(total(first, 'filevora.upload.count'), 1);
    const size = first.find((item) => item.name === 'filevora.upload.size');
    assert.equal(size?.unit, 'By');
    assert.equal(size?.scope, 'filevora');
    assert.deepEqual(
      typeof size?.points[0]?.value === 'object' && size.points[0].value.count,
      1,
    );
    // Collecting again does not double count.
    assert.equal(total(await tel.metrics(), 'filevora.upload.count'), 1);

    await tel.reset();
    assert.deepEqual(tel.spans(), []);
    assert.deepEqual(await tel.metrics(), []);
    await uploadBytes(harness, samplePng(), 'second.png', 'image/png');
    assert.equal(total(await tel.metrics(), 'filevora.upload.count'), 1);
    assert.ok(tel.spanNames().includes('filevora.upload.complete'));
    // reset() without await: metrics() waits for it.
    void tel.reset();
    assert.equal(total(await tel.metrics(), 'filevora.upload.count'), 0);
  } finally {
    await harness.close();
    await tel.stop();
  }
  assert.equal(await contextPropagates(), false, 'context manager removed');
});

test('metrics() adds counters and merges histograms across collections, keeps the last gauge value, and stop() is idempotent', async () => {
  const tel = await captureTelemetry();
  try {
    const meter = (
      tel.meterProvider as unknown as {
        getMeter(name: string): ReturnType<typeof metrics.getMeter>;
      }
    ).getMeter('host-app');
    const counter = meter.createCounter('host.count');
    const histogram = meter.createHistogram('host.latency');
    let gaugeValue = 5;
    meter
      .createObservableGauge('host.depth')
      .addCallback((result) => result.observe(gaugeValue));
    counter.add(2);
    histogram.record(10);
    const first = await tel.metrics();
    assert.equal(total(first, 'host.count'), 2);
    counter.add(3);
    histogram.record(30);
    gaugeValue = 9;
    const second = await tel.metrics();
    assert.equal(total(second, 'host.count'), 5);
    const latency = second.find((item) => item.name === 'host.latency');
    assert.deepEqual(latency?.points[0]?.value, { count: 2, sum: 40 });
    const depth = second.find((item) => item.name === 'host.depth');
    assert.equal(depth?.points[0]?.value, 9);
    // Spans keep links, events, and an error status message.
    const tracer = (tel.tracerProvider as unknown as TracerProvider).getTracer(
      'host-app',
    );
    const target = tracer.startSpan('linked.target');
    target.end();
    const span = tracer.startSpan('with.details', {
      links: [{ context: target.spanContext(), attributes: { kind: 'x' } }],
    });
    span.addEvent('step', { n: 1 });
    span.setStatus({ code: 2, message: 'went wrong' });
    span.end();
    const details = tel.spans().find((item) => item.name === 'with.details');
    assert.deepEqual(details?.links, [
      {
        traceId: target.spanContext().traceId,
        spanId: target.spanContext().spanId,
        attributes: { kind: 'x' },
      },
    ]);
    assert.deepEqual(details?.events, [{ name: 'step', attributes: { n: 1 } }]);
    assert.deepEqual(details?.status, { code: 'error', message: 'went wrong' });
  } finally {
    await tel.stop();
  }
  await tel.stop();
  // After stop() the last snapshot stays readable; nothing new is collected.
  assert.equal(total(await tel.metrics(), 'host.count'), 5);
});

test('{ global: true } swaps in a W3C propagator and restores the previous one', async () => {
  const previous = {
    inject: (_ctx: unknown, carrier: Record<string, string>) => {
      carrier['x-previous'] = '1';
    },
    extract: (ctx: unknown) => ctx,
    fields: () => ['x-previous'],
  };
  propagation.setGlobalPropagator(previous as never);
  try {
    const tel = await captureTelemetry({ global: true });
    assert.deepEqual(propagation.fields(), ['traceparent', 'tracestate']);
    await tel.stop();
    assert.deepEqual(propagation.fields(), ['x-previous']);
  } finally {
    propagation.disable();
  }
});

test('an existing context manager is kept, also after stop()', async () => {
  const restore = installContextManager();
  try {
    const tel = await captureTelemetry();
    await tel.stop();
    assert.equal(await contextPropagates(), true);
  } finally {
    restore();
  }
});

test('{ global: true } captures code that uses the global providers and restores the previous globals', async () => {
  const previousTracing = memoryTracing();
  const previousMeters = memoryMetrics();
  trace.setGlobalTracerProvider(previousTracing.provider);
  metrics.setGlobalMeterProvider(previousMeters.provider);
  try {
    const tel = await captureTelemetry({ global: true });
    const span = trace.getTracer('host-app').startSpan('host.request');
    await context.with(trace.setSpan(context.active(), span), async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      trace.getTracer('host-app').startSpan('host.child').end();
    });
    span.end();
    metrics.getMeter('host-app').createCounter('host.requests').add(2);
    const spans = tel.spans();
    assert.deepEqual(
      spans.map((item) => item.name),
      ['host.child', 'host.request'],
    );
    assert.equal(spans[0]?.parentSpanId, spans[1]?.spanId);
    assert.equal(spans[0]?.scope, 'host-app');
    const captured = await tel.metrics();
    assert.equal(total(captured, 'host.requests'), 2);
    assert.deepEqual(previousTracing.spans(), []);
    await tel.stop();
    // The previous providers are the globals again.
    trace.getTracer('host-app').startSpan('after.stop').end();
    assert.deepEqual(
      previousTracing.spans().map((item) => item.name),
      ['after.stop'],
    );
    metrics.getMeter('host-app').createCounter('after.stop').add(1);
    assert.ok((await previousMeters.names()).includes('after.stop'));
    assert.equal(await contextPropagates(), false);
  } finally {
    await previousTracing.shutdown();
    await previousMeters.shutdown();
  }
});

test('{ global: true } without previous globals leaves none behind', async () => {
  const tel = await captureTelemetry({ global: true });
  await tel.stop();
  const proxy = trace.getTracerProvider() as { getDelegate?: () => object };
  const delegate = proxy.getDelegate?.() ?? proxy;
  assert.match(delegate.constructor.name, /^Noop/);
  assert.match(metrics.getMeterProvider().constructor.name, /^Noop/);
});

test('resolveFrom (directory, file path, or file: URL) is tried before the working directory', async () => {
  // A stub `@opentelemetry/sdk-trace` that counts its loads and re-exports
  // the real one; only `resolveFrom` can find it.
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-resolve-from-'));
  const real = createRequire(import.meta.url).resolve(
    '@opentelemetry/sdk-trace',
  );
  const stub = path.join(dir, 'node_modules', '@opentelemetry', 'sdk-trace');
  mkdirSync(stub, { recursive: true });
  writeFileSync(
    path.join(stub, 'package.json'),
    JSON.stringify({ name: '@opentelemetry/sdk-trace', main: 'index.js' }),
  );
  writeFileSync(
    path.join(stub, 'index.js'),
    `globalThis.__filevoraStubLoads = (globalThis.__filevoraStubLoads ?? 0) + 1;\nmodule.exports = require(${JSON.stringify(real)});\n`,
  );
  const loads = () =>
    (globalThis as { __filevoraStubLoads?: number }).__filevoraStubLoads ?? 0;
  try {
    const plain = await captureTelemetry();
    await plain.stop();
    assert.equal(loads(), 0, 'not found from the working directory');
    for (const resolveFrom of [
      dir,
      path.join(dir, 'some.test.ts'),
      pathToFileURL(path.join(dir, 'some.test.ts')),
      pathToFileURL(path.join(dir, 'some.test.ts')).href,
    ]) {
      const tel = await captureTelemetry({ resolveFrom });
      try {
        (tel.tracerProvider as TracerProvider)
          .getTracer('t')
          .startSpan('resolved')
          .end();
        assert.deepEqual(tel.spanNames(), ['resolved']);
      } finally {
        await tel.stop();
      }
    }
    // One load: the CommonJS cache serves the same stub afterwards.
    assert.equal(loads(), 1);
  } finally {
    delete (globalThis as { __filevoraStubLoads?: number }).__filevoraStubLoads;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('without the OpenTelemetry packages it throws INVALID_CONFIG naming them', async () => {
  const child = spawn(
    process.execPath,
    [
      '--import',
      BLOCK,
      '--input-type=module',
      '-e',
      `const { captureTelemetry } = await import(${JSON.stringify(TESTING)});
       try { await captureTelemetry(); console.log('resolved'); }
       catch (error) { console.log(JSON.stringify({ code: error.code, message: error.message })); }`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('exit', (exit) => {
      clearTimeout(timer);
      resolve(exit);
    });
  });
  assert.equal(code, 0);
  const result = JSON.parse(stdout.trim()) as { code: string; message: string };
  assert.equal(result.code, 'INVALID_CONFIG');
  for (const name of [
    '@opentelemetry/api',
    '@opentelemetry/sdk-trace',
    '@opentelemetry/sdk-metrics',
    '@opentelemetry/context-async-hooks',
  ]) {
    assert.ok(result.message.includes(name), name);
  }
});
