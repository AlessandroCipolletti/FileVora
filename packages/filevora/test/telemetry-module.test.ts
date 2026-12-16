import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, before, beforeEach, describe, test } from 'node:test';
import {
  context,
  metrics,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  trace,
} from '@opentelemetry/api';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import { redactConfig, resolveConfig } from '../dist/config/load.js';
import { ENV_OPTION_MAP } from '../dist/config/schema.js';
import { ERROR_CATALOG } from '../dist/errors/catalog.js';
import { fail } from '../dist/errors/error.js';
import { HTTP_ROUTES } from '../dist/http/route-table.js';
import { BUILTIN_PRESETS } from '../dist/presets/catalog.js';
import { loadOtelApi, otelApiInfo } from '../dist/telemetry/api.js';
import {
  fileKindOf,
  metricAttributes,
  spanAttributes,
  statusClass,
} from '../dist/telemetry/attributes.js';
import {
  TELEMETRY_ATTRIBUTES,
  TELEMETRY_METRICS,
  TELEMETRY_SPAN_EVENTS,
  TELEMETRY_SPANS,
} from '../dist/telemetry/catalog.js';
import {
  currentTelemetry,
  flushTelemetry,
  linkFromCarrier,
  NOOP_TELEMETRY,
  telemetryFor,
} from '../dist/telemetry/index.js';
import type { ResolvedTelemetry } from '../dist/telemetry/types.js';
import { FILEVORA_VERSION } from '../dist/version.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import {
  installContextManager,
  memoryMetrics,
  memoryTracing,
} from './telemetry-helpers.ts';

const PACKAGE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

/** Run an ESM snippet in a fresh Node process from the package directory. */
function runChild(script: string, preload?: string): unknown {
  const result = spawnSync(
    process.execPath,
    [
      ...(preload ? ['--import', pathToFileURL(preload).href] : []),
      '--input-type=module',
      '--eval',
      script,
    ],
    { cwd: PACKAGE_DIR, encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(result.status, 0, result.stderr);
  const last = result.stdout.trim().split('\n').at(-1) ?? '';
  return JSON.parse(last);
}

const DEFAULTS: ResolvedTelemetry = {
  enabled: true,
  recordIds: true,
  recordTenant: false,
  metricTenantAttribute: false,
  segmentSpans: false,
  propagateWebhooks: false,
};

const BASE_ENV = {
  FILEVORA_ENV: 'test',
  FILEVORA_DATABASE_URL: 'sqlite://./telemetry-config.sqlite',
  REDIS_URL: 'redis://127.0.0.1:6379',
  FILEVORA_S3_BUCKET: 'telemetry-config',
};

function handleWith(
  settings: Partial<ResolvedTelemetry>,
  env = 'test',
): ReturnType<typeof telemetryFor> {
  return telemetryFor({ env, telemetry: { ...DEFAULTS, ...settings } });
}

let restoreContext: () => void;
const tracing = memoryTracing();

before(() => {
  restoreContext = installContextManager();
});

after(async () => {
  await tracing.shutdown();
  restoreContext();
});

beforeEach(() => tracing.reset());

test('loadOtelApi returns the API and otelApiInfo reports its version', () => {
  const api = loadOtelApi();
  assert.ok(api);
  assert.equal(typeof api.trace.getTracer, 'function');
  const info = otelApiInfo();
  assert.equal(info.installed, true);
  assert.match(info.version ?? '', /^\d+\.\d+\.\d+/);
});

describe('lazy loading', () => {
  test('with the API absent every entry point is a no-op', () => {
    const result = runChild(
      `
      import { loadOtelApi, otelApiInfo } from './dist/telemetry/api.js';
      import {
        currentTelemetry, flushTelemetry, linkFromCarrier, NOOP_TELEMETRY, telemetryFor,
      } from './dist/telemetry/index.js';
      const handle = telemetryFor({
        env: 'test',
        telemetry: { enabled: true, recordIds: true, recordTenant: false,
          metricTenantAttribute: false, segmentSpans: false, propagateWebhooks: false },
      });
      let thunk = 0;
      const value = await handle.operation('file.read', () => { thunk += 1; return {}; }, () => 'ran');
      await flushTelemetry(50);
      console.log(JSON.stringify({
        api: loadOtelApi(),
        info: otelApiInfo(),
        noop: handle === NOOP_TELEMETRY && currentTelemetry() === NOOP_TELEMETRY,
        value,
        thunk,
        carrier: handle.injectCarrier() ?? null,
        link: linkFromCarrier({ traceparent: '00-${'a'.repeat(32)}-${'b'.repeat(16)}-01' }),
      }));
      `,
      path.join(PACKAGE_DIR, 'test/fixtures/block-otel.mjs'),
    );
    assert.deepEqual(result, {
      api: null,
      info: { installed: false, version: null },
      noop: true,
      value: 'ran',
      thunk: 0,
      carrier: null,
      link: null,
    });
  });

  test('disabled telemetry never loads the API', () => {
    const result = runChild(`
      import { createRequire } from 'node:module';
      import { resolveConfig } from './dist/config/load.js';
      import './dist/server/index.js';
      import './dist/http/index.js';
      import './dist/worker/index.js';
      import {
        currentTelemetry, flushTelemetry, linkFromCarrier, NOOP_TELEMETRY, telemetryFor,
      } from './dist/telemetry/index.js';
      const config = resolveConfig({}, {
        FILEVORA_ENV: 'test',
        FILEVORA_DATABASE_URL: 'sqlite://./unused.sqlite',
        REDIS_URL: 'redis://127.0.0.1:6379',
        FILEVORA_S3_BUCKET: 'unused',
        FILEVORA_OTEL_ENABLED: 'false',
      });
      const handle = telemetryFor(config);
      await handle.span('filevora.file.read', {}, () => undefined);
      currentTelemetry();
      linkFromCarrier({ traceparent: '00-${'a'.repeat(32)}-${'b'.repeat(16)}-01' });
      await flushTelemetry(50);
      const loaded = Object.keys(createRequire(import.meta.url).cache)
        .filter((key) => key.includes('@opentelemetry'));
      console.log(JSON.stringify({ noop: handle === NOOP_TELEMETRY, loaded }));
    `);
    assert.deepEqual(result, { noop: true, loaded: [] });
  });

  test('no emitted file imports @opentelemetry/* outside the guarded loader', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(?:js|d\.ts)$/.test(entry.name)) files.push(full);
      }
    };
    walk(path.join(PACKAGE_DIR, 'dist'));
    const staticImport =
      /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]@opentelemetry\//m;
    const offenders = files
      .filter((file) => staticImport.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(PACKAGE_DIR, file));
    // api.d.ts names the API type for the internal facade only.
    assert.deepEqual(offenders, ['dist/telemetry/api.d.ts']);
  });

  test('public type declarations never reach @opentelemetry/api', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8'),
    ) as { exports: Record<string, { types?: string }> };
    const queue = Object.values(manifest.exports)
      .map((entry) => entry.types)
      .filter((types): types is string => typeof types === 'string')
      .map((types) => path.join(PACKAGE_DIR, types));
    assert.ok(queue.length > 5);
    const seen = new Set<string>();
    const specifier = /(?:from\s*|import\s*\(\s*)['"]([^'"]+)['"]/g;
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file) || !fs.existsSync(file)) continue;
      seen.add(file);
      const source = fs.readFileSync(file, 'utf8');
      for (const [, spec] of source.matchAll(specifier)) {
        assert.ok(
          !spec!.startsWith('@opentelemetry/'),
          `${path.relative(PACKAGE_DIR, file)} references ${spec}`,
        );
        if (spec!.startsWith('.')) {
          queue.push(
            path.resolve(path.dirname(file), spec!.replace(/\.js$/, '.d.ts')),
          );
        }
      }
    }
    assert.ok(
      [...seen].some((file) => file.endsWith('telemetry/types.d.ts')),
      'the walk reaches the telemetry option types',
    );
    assert.ok(
      ![...seen].some((file) =>
        /telemetry[\\/](?:api|index)\.d\.ts$/.test(file),
      ),
      'the facade declarations stay internal',
    );
  });
});

describe('no-op handle', () => {
  test('disabled telemetry is NOOP_TELEMETRY and never evaluates attributes', async () => {
    const handle = handleWith({ enabled: false });
    assert.equal(handle, NOOP_TELEMETRY);
    assert.equal(handle.active, false);
    let thunkCalls = 0;
    const order: string[] = [];
    const pending = handle.span(
      'filevora.upload.create',
      () => {
        thunkCalls += 1;
        return {};
      },
      (span) => {
        order.push('fn');
        assert.equal(span.recording, false);
        return 42;
      },
    );
    order.push('after-call');
    assert.deepEqual(order, ['fn', 'after-call']);
    assert.equal(await pending, 42);
    assert.equal(thunkCalls, 0);

    const boom = new Error('original');
    await assert.rejects(
      handle.operation('file.read', {}, () => {
        throw boom;
      }),
      (error: unknown) => error === boom,
    );
    assert.equal(handle.injectCarrier(), undefined);
    assert.equal(await handle.suppressed(() => 'ok'), 'ok');
    handle.observeQueueDepth(async () => ({}))();
    assert.equal(tracing.spans().length, 0);
  });

  test('the same config object returns the same handle', () => {
    const config = { env: 'test', telemetry: { ...DEFAULTS } };
    assert.equal(telemetryFor(config), telemetryFor(config));
    assert.notEqual(telemetryFor(config), NOOP_TELEMETRY);
  });

  test('currentTelemetry is the no-op outside a Filevora span', () => {
    assert.equal(currentTelemetry(), NOOP_TELEMETRY);
  });
});

describe('spans with an in-memory SDK', () => {
  test('explicit tracerProvider exports spans with the filevora scope', async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    assert.equal(handle.active, true);
    const value = await handle.span(
      'filevora.storage.put',
      { 'filevora.storage.operation': 'put', 'filevora.bytes': 10 },
      async (span) => {
        assert.equal(span.recording, true);
        assert.equal(currentTelemetry(), handle);
        return 'done';
      },
      { kind: 'client' },
    );
    assert.equal(value, 'done');
    const [span] = tracing.spans();
    assert.ok(span);
    assert.equal(span.name, 'filevora.storage.put');
    assert.equal(span.kind, SpanKind.CLIENT);
    assert.equal(span.instrumentationScope.name, 'filevora');
    assert.equal(span.instrumentationScope.version, FILEVORA_VERSION);
    assert.equal(span.instrumentationScope.schemaUrl, undefined);
    assert.equal(span.attributes['filevora.storage.operation'], 'put');
    assert.equal(span.attributes['filevora.bytes'], 10);
  });

  test('nested spans form parent and child across await', async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    await handle.operation('upload.complete', {}, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await handle.span('filevora.upload.assemble', {}, async () => {
        await new Promise((resolve) => setImmediate(resolve));
        await currentTelemetry().span(
          'filevora.storage.get',
          {},
          () => undefined,
        );
      });
    });
    const spans = tracing.spans();
    const byName = new Map(spans.map((span) => [span.name, span]));
    const root = byName.get('filevora.upload.complete');
    const middle = byName.get('filevora.upload.assemble');
    const leaf = byName.get('filevora.storage.get');
    assert.ok(root && middle && leaf);
    assert.equal(root.attributes['filevora.operation'], 'upload.complete');
    assert.equal(middle.parentSpanContext?.spanId, root.spanContext().spanId);
    assert.equal(leaf.parentSpanContext?.spanId, middle.spanContext().spanId);
    assert.equal(leaf.spanContext().traceId, root.spanContext().traceId);
  });

  test('operation inside operation reuses the outer span', async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    await handle.operation(
      'upload.complete',
      { 'filevora.route': 'complete-upload' },
      async (outer) => {
        await handle.operation(
          'upload.complete',
          { 'filevora.upload.mode': 'chunked' },
          (inner) => {
            assert.equal(inner, outer);
          },
        );
        handle.setAttributes({ 'filevora.bytes': 7 });
        handle.spanEvent('filevora.event.written', {
          'filevora.event.type': 'file.ready',
          'filevora.event.id': 'evt_1',
        });
      },
    );
    const spans = tracing.spans();
    assert.equal(spans.length, 1);
    const [span] = spans;
    assert.ok(span);
    assert.equal(span.attributes['filevora.route'], 'complete-upload');
    assert.equal(span.attributes['filevora.upload.mode'], 'chunked');
    assert.equal(span.attributes['filevora.bytes'], 7);
    assert.equal(span.events[0]?.name, 'filevora.event.written');
    assert.equal(span.events[0]?.attributes?.['filevora.event.id'], 'evt_1');
  });

  test('background work never reuses an ended operation span', async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let background: Promise<void> | undefined;
    await handle.operation('file.import', {}, () => {
      // Launched like `finishRemote`: it keeps this context after the end.
      background = (async () => {
        await gate;
        handle.setAttributes({ 'filevora.bytes': 99 });
        await handle.operation('process.request', {}, (span) => {
          assert.equal(span.recording, true);
          handle.setAttributes({ 'filevora.count': 2 });
        });
      })();
    });
    release();
    await background;
    const spans = tracing.spans();
    const parent = spans.find((span) => span.name === 'filevora.file.import');
    const child = spans.find(
      (span) => span.name === 'filevora.process.request',
    );
    assert.ok(parent && child);
    assert.equal(parent.attributes['filevora.bytes'], undefined);
    assert.equal(child.attributes['filevora.count'], 2);
    assert.equal(child.parentSpanContext?.spanId, parent.spanContext().spanId);
  });

  test('unknown operation throws in test and is a no-op elsewhere', async () => {
    const testHandle = handleWith({ tracerProvider: tracing.provider });
    await assert.rejects(
      testHandle.operation('not.real', {}, () => 1),
      /Unknown telemetry operation/,
    );
    const prod = handleWith({ tracerProvider: tracing.provider }, 'production');
    assert.equal(await prod.operation('not.real', {}, () => 1), 1);
    assert.equal(tracing.spans().length, 0);
  });

  test('suppressed runs emit no Filevora spans', async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    await handle.operation('events.read', {}, async () => {
      await handle.suppressed(async () => {
        assert.equal(currentTelemetry(), handle);
        await handle.span('filevora.storage.list', {}, (span) => {
          assert.equal(span.recording, false);
        });
        await handle.operation('events.read', {}, () => undefined);
      });
    });
    assert.deepEqual(
      tracing.spans().map((span) => span.name),
      ['filevora.events.read'],
    );
  });

  test('setAttributes and spanEvent inside suppressed() leave the enclosing span alone', async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    await handle.span(
      'filevora.events.stream',
      { 'filevora.operation': 'events.read' },
      async () => {
        await handle.suppressed(() => {
          handle.setAttributes({ 'filevora.events.count': 3 });
          handle.spanEvent('filevora.event.written', {
            'filevora.event.type': 'file.trashed',
          });
        });
        handle.setAttributes({ 'filevora.route': 'stream-events' });
      },
    );
    const [stream] = tracing.spans();
    assert.equal(stream?.attributes['filevora.events.count'], undefined);
    assert.equal(stream?.attributes['filevora.route'], 'stream-events');
    assert.deepEqual(stream?.events, []);
  });

  test('root spans start a new trace and carry links', async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    let carrier: Record<string, string> | undefined;
    await handle.span(
      'filevora.job.enqueue',
      {},
      () => {
        carrier = handle.injectCarrier();
      },
      { kind: 'producer' },
    );
    assert.ok(carrier);
    await handle.operation('upload.complete', {}, async () => {
      await handle.span('filevora.job.process', {}, () => undefined, {
        kind: 'consumer',
        root: true,
        links: [{ carrier: carrier!, type: 'enqueue' }],
      });
    });
    const enqueue = tracing
      .spans()
      .find((s) => s.name === 'filevora.job.enqueue');
    const job = tracing.spans().find((s) => s.name === 'filevora.job.process');
    const op = tracing
      .spans()
      .find((s) => s.name === 'filevora.upload.complete');
    assert.ok(enqueue && job && op);
    assert.equal(job.parentSpanContext, undefined);
    assert.notEqual(job.spanContext().traceId, op.spanContext().traceId);
    assert.equal(job.links.length, 1);
    assert.equal(job.links[0]?.context.spanId, enqueue.spanContext().spanId);
    assert.equal(job.links[0]?.attributes?.['filevora.link.type'], 'enqueue');
  });

  test('metric helpers record to the explicit meter provider with catalog units', async () => {
    const meters = memoryMetrics();
    const handle = handleWith({
      tracerProvider: tracing.provider,
      meterProvider: meters.provider,
    });
    assert.equal(handle.metering, true);
    handle.count('filevora.upload.count', 1, {
      'filevora.upload.mode': 'url',
      'filevora.outcome': 'succeeded',
      // Gated: dropped without `metricTenantAttribute`.
      'filevora.tenant.id': 'acme',
    });
    handle.record('filevora.upload.size', 10, {});
    // Negative and non-finite values are dropped.
    handle.record('filevora.upload.size', -1, {});
    handle.count('filevora.upload.count', Number.NaN, {});
    const { resourceMetrics } = await meters.collect();
    const scope = resourceMetrics.scopeMetrics.find(
      (entry) => entry.scope.name === 'filevora',
    );
    assert.equal(scope?.scope.version, FILEVORA_VERSION);
    const count = scope?.metrics.find(
      (metric) => metric.descriptor.name === 'filevora.upload.count',
    );
    assert.equal(count?.descriptor.unit, '{upload}');
    assert.deepEqual(
      count?.dataPoints.map((point) => point.attributes),
      [{ 'filevora.upload.mode': 'url', 'filevora.outcome': 'succeeded' }],
    );
    assert.equal(count?.dataPoints[0]?.value, 1);
    const size = scope?.metrics.find(
      (metric) => metric.descriptor.name === 'filevora.upload.size',
    );
    assert.equal(size?.descriptor.unit, 'By');
    const histogram = size?.dataPoints[0]?.value as {
      count: number;
      sum: number;
      buckets: { boundaries: number[] };
    };
    assert.equal(histogram.count, 1);
    assert.equal(histogram.sum, 10);
    // Bucket advice from the catalog.
    assert.equal(histogram.buckets.boundaries[0], 1024);
    await meters.shutdown();
  });

  test('metric attributes outside the metric catalog list throw in tests, are dropped elsewhere', async () => {
    const meters = memoryMetrics();
    const strict = handleWith({ meterProvider: meters.provider });
    for (const key of ['filevora.delivery.kind', 'filevora.file.id']) {
      assert.throws(
        () => strict.count('filevora.upload.count', 1, { [key]: 'content' }),
        /not declared for metric "filevora.upload.count"/,
      );
    }
    const lenient = handleWith(
      { meterProvider: meters.provider },
      'production',
    );
    lenient.count('filevora.upload.count', 1, {
      'filevora.upload.mode': 'url',
      'filevora.delivery.kind': 'content',
      'filevora.file.id': 'file_abc',
      'filevora.job.id': 'job_abc',
    });
    const { resourceMetrics } = await meters.collect();
    const attributes = resourceMetrics.scopeMetrics.flatMap((scope) =>
      scope.metrics.flatMap((metric) =>
        (metric.dataPoints as Array<{ attributes: unknown }>).map(
          (point) => point.attributes,
        ),
      ),
    );
    assert.deepEqual(attributes, [{ 'filevora.upload.mode': 'url' }]);
    await meters.shutdown();
  });

  test('metric tenant attribute needs metricTenantAttribute', async () => {
    const meters = memoryMetrics();
    const handle = handleWith({
      meterProvider: meters.provider,
      metricTenantAttribute: true,
    });
    handle.count('filevora.events.written', 1, {
      'filevora.event.type': 'file.trashed',
      'filevora.tenant.id': 'acme',
    });
    const { resourceMetrics } = await meters.collect();
    const point = resourceMetrics.scopeMetrics[0]?.metrics[0]?.dataPoints[0];
    assert.deepEqual(point?.attributes, {
      'filevora.event.type': 'file.trashed',
      'filevora.tenant.id': 'acme',
    });
    await meters.shutdown();
  });

  test('without a meter provider nothing is recorded and metering is false', () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    assert.equal(handle.metering, false);
    handle.count('filevora.upload.count', 1, {});
    assert.equal(handle.observeQueueDepth(async () => ({}))(), undefined);
  });

  test('a throwing meter provider never breaks the caller', () => {
    const handle = handleWith({
      meterProvider: {
        getMeter() {
          return {
            createCounter() {
              throw new Error('boom');
            },
            createHistogram() {
              return {
                record() {
                  throw new Error('boom');
                },
              };
            },
          };
        },
      },
    });
    handle.count('filevora.upload.count', 1, {});
    handle.record('filevora.upload.size', 1, {});
  });

  test('queue depth: reports cached counts per state, stops after unregister', async () => {
    const meters = memoryMetrics();
    const handle = handleWith({ meterProvider: meters.provider });
    let reads = 0;
    const unregister = handle.observeQueueDepth(async () => {
      reads += 1;
      return { waiting: 2, prioritized: 1, active: 1, delayed: 1, failed: 0 };
    });
    await new Promise((resolve) => setImmediate(resolve));
    const depth = async () => {
      const { resourceMetrics } = await meters.collect();
      return (
        resourceMetrics.scopeMetrics[0]?.metrics.find(
          (metric) => metric.descriptor.name === 'filevora.queue.depth',
        )?.dataPoints ?? []
      ).map((point) => [point.attributes['filevora.queue.state'], point.value]);
    };
    assert.deepEqual(await depth(), [
      ['waiting', 3],
      ['active', 1],
      ['delayed', 1],
      ['failed', 0],
    ]);
    await depth();
    // Read once at registration; collections within 15 s reuse it.
    assert.equal(reads, 1);
    unregister();
    unregister();
    const observedAfter = await depth();
    assert.equal(reads, 1);
    assert.ok(observedAfter.length === 0 || observedAfter.length === 4);
    await meters.shutdown();
  });

  test('a metric used with the wrong instrument throws in tests and records nothing elsewhere', async () => {
    const meters = memoryMetrics();
    const strict = handleWith({ meterProvider: meters.provider });
    assert.throws(
      () => strict.record('filevora.upload.count', 1, {}),
      /"filevora.upload.count" is not a histogram/,
    );
    assert.throws(
      () => strict.count('filevora.upload.size', 1, {}),
      /"filevora.upload.size" is not a counter/,
    );
    const lenient = handleWith(
      { meterProvider: meters.provider },
      'production',
    );
    lenient.record('filevora.upload.count', 1, {});
    lenient.count('filevora.upload.size', 1, {});
    lenient.count('filevora.no.such.metric' as never, 1, {});
    lenient.count('filevora.upload.count', Number.POSITIVE_INFINITY, {});
    assert.deepEqual(await meters.names(), []);
    await meters.shutdown();
  });

  test('queue depth: a read that throws, rejects, or returns junk reports nothing and never throws', async () => {
    const meters = memoryMetrics();
    const handle = handleWith({ meterProvider: meters.provider });
    const points = async () =>
      (
        (await meters.collect()).resourceMetrics.scopeMetrics[0]?.metrics.find(
          (metric) => metric.descriptor.name === 'filevora.queue.depth',
        )?.dataPoints ?? []
      ).map((point) => [point.attributes['filevora.queue.state'], point.value]);
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    for (const read of [
      () => {
        throw new Error('redis down');
      },
      () => Promise.reject(new Error('redis down')),
      () => Promise.resolve(null as never),
      () => Promise.resolve('7' as never),
    ]) {
      const unregister = handle.observeQueueDepth(
        read as () => Promise<Record<string, number>>,
      );
      await settle();
      assert.deepEqual(await points(), []);
      unregister();
    }
    // Non-finite counts are skipped; missing states report 0.
    const unregister = handle.observeQueueDepth(async () => ({
      waiting: Number.NaN,
      active: 2,
      delayed: Number.POSITIVE_INFINITY,
    }));
    await settle();
    assert.deepEqual(await points(), [
      ['active', 2],
      ['failed', 0],
    ]);
    unregister();
    await meters.shutdown();
  });

  test('queue depth: counts older than 15 s are read again on the next collection', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const meters = memoryMetrics();
    const handle = handleWith({ meterProvider: meters.provider });
    let reads = 0;
    const unregister = handle.observeQueueDepth(async () => {
      reads += 1;
      return { waiting: reads, active: 0, delayed: 0, failed: 0 };
    });
    const waiting = async () =>
      (await meters.collect()).resourceMetrics.scopeMetrics[0]?.metrics
        .find((metric) => metric.descriptor.name === 'filevora.queue.depth')
        ?.dataPoints.find(
          (point) => point.attributes['filevora.queue.state'] === 'waiting',
        )?.value;
    try {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(await waiting(), 1);
      t.mock.timers.tick(14_999);
      assert.equal(await waiting(), 1);
      assert.equal(reads, 1);
      t.mock.timers.tick(1);
      // This collection starts the read and still reports the cached counts.
      assert.equal(await waiting(), 1);
      assert.equal(reads, 2);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(await waiting(), 2);
    } finally {
      unregister();
      await meters.shutdown();
    }
  });
});

describe('fail() rules (D15)', () => {
  test('4xx SDK errors leave the status unset', async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    await handle.span('filevora.file.read', {}, (span) => {
      span.fail(fail('NOT_FOUND'));
    });
    const [span] = tracing.spans();
    assert.ok(span);
    assert.equal(span.status.code, 0);
    assert.equal(span.attributes['error.type'], 'NOT_FOUND');
    assert.equal(span.attributes['filevora.error.code'], 'NOT_FOUND');
    assert.equal(span.events.length, 0);
  });

  test('5xx SDK errors set ERROR and record the catalog message', async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    const error = fail('STORAGE_UNAVAILABLE', {
      message: 'bucket private-bucket key t/abc.png failed',
    });
    await assert.rejects(
      handle.span('filevora.storage.put', {}, () => {
        throw error;
      }),
      (thrown: unknown) => thrown === error,
    );
    const [span] = tracing.spans();
    assert.ok(span);
    assert.equal(span.status.code, 2);
    assert.equal(span.attributes['error.type'], 'STORAGE_UNAVAILABLE');
    const exception = span.events.find((event) => event.name === 'exception');
    assert.ok(exception);
    assert.equal(
      exception.attributes?.['exception.message'],
      ERROR_CATALOG.STORAGE_UNAVAILABLE.message,
    );
    assert.equal(JSON.stringify(span.events).includes('private-bucket'), false);
  });

  test('forceError marks a 4xx job failure as ERROR', async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    await handle.span('filevora.job.process', {}, (span) => {
      span.fail(fail('NOT_FOUND'), { forceError: true });
    });
    assert.equal(tracing.spans()[0]?.status.code, 2);
  });

  test('plain errors become _OTHER with a redacted message and no stack', async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    const error = new Error('secret path /x/y.png');
    await assert.rejects(
      handle.span('filevora.processing.sharp', {}, () => {
        throw error;
      }),
      (thrown: unknown) => thrown === error,
    );
    const [span] = tracing.spans();
    assert.ok(span);
    assert.equal(span.status.code, 2);
    assert.equal(span.status.message, undefined);
    assert.equal(span.attributes['error.type'], '_OTHER');
    assert.equal(span.attributes['filevora.error.code'], undefined);
    const exception = span.events.find((event) => event.name === 'exception');
    assert.ok(exception);
    assert.equal(exception.attributes?.['exception.message'], 'redacted');
    assert.equal(exception.attributes?.['exception.stacktrace'], undefined);
    const dump = JSON.stringify({
      attributes: span.attributes,
      events: span.events,
      status: span.status,
    });
    assert.equal(dump.includes('secret path'), false);
    assert.equal(dump.includes('y.png'), false);
  });

  test("errorStatus 'always': a thrown 4xx is ERROR, a plain error takes the code set before it", async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    await assert.rejects(
      handle.span(
        'filevora.job.process',
        {},
        () => {
          throw fail('NOT_FOUND');
        },
        { errorStatus: 'always' },
      ),
    );
    await assert.rejects(
      handle.span(
        'filevora.job.process',
        {},
        (span) => {
          span.set({ 'filevora.error.code': 'FFMPEG_NOT_FOUND' });
          throw new Error('FFMPEG_NOT_FOUND: /secret/bin/ffmpeg missing');
        },
        { errorStatus: 'always' },
      ),
    );
    const [notFound, wrapped] = tracing.spans();
    assert.ok(notFound && wrapped);
    assert.equal(notFound.status.code, 2);
    assert.equal(notFound.attributes['error.type'], 'NOT_FOUND');
    assert.equal(wrapped.status.code, 2);
    assert.equal(wrapped.attributes['error.type'], 'FFMPEG_NOT_FOUND');
    const exception = wrapped.events.find(
      (event) => event.name === 'exception',
    );
    assert.equal(
      exception?.attributes?.['exception.message'],
      ERROR_CATALOG.FFMPEG_NOT_FOUND.message,
    );
    assert.equal(JSON.stringify(wrapped.events).includes('/secret'), false);
  });

  test("errorStatus 'always': CANCELLED stays UNSET with outcome cancelled", async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    await assert.rejects(
      handle.span(
        'filevora.job.process',
        {},
        () => {
          throw fail('CANCELLED');
        },
        { errorStatus: 'always' },
      ),
    );
    const [span] = tracing.spans();
    assert.ok(span);
    assert.equal(span.status.code, 0);
    assert.equal(span.attributes['filevora.outcome'], 'cancelled');
    assert.equal(span.attributes['error.type'], undefined);
    assert.equal(span.events.length, 0);
  });

  test('a root span starts a new trace and does not inherit the operation span', async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    let traceparent: string | undefined;
    await handle.operation('upload.complete', {}, async () => {
      await handle.span(
        'filevora.job.process',
        {},
        async () => {
          traceparent = handle.traceparent();
          // No operation span to reuse inside a new trace: a new one starts.
          await handle.operation('file.read', {}, () => undefined);
        },
        { kind: 'consumer', root: true },
      );
    });
    const op = tracing
      .spans()
      .find((span) => span.name === 'filevora.upload.complete');
    const job = tracing
      .spans()
      .find((span) => span.name === 'filevora.job.process');
    const read = tracing
      .spans()
      .find((span) => span.name === 'filevora.file.read');
    assert.ok(op && job && read);
    assert.equal(job.parentSpanContext, undefined);
    assert.notEqual(job.spanContext().traceId, op.spanContext().traceId);
    assert.equal(read.parentSpanContext?.spanId, job.spanContext().spanId);
    assert.equal(
      traceparent,
      `00-${job.spanContext().traceId}-${job.spanContext().spanId}-01`,
    );
    assert.equal(NOOP_TELEMETRY.traceparent(), undefined);
  });
});

describe('attribute filter', () => {
  test('unknown keys throw in test and are dropped elsewhere', () => {
    const input = { 'filevora.nope': 'x' } as never;
    assert.throws(
      () => spanAttributes(input, DEFAULTS, 'test'),
      /Unknown telemetry attribute/,
    );
    assert.deepEqual(spanAttributes(input, DEFAULTS, 'production'), {});
  });

  test('privacy gates', () => {
    const input = {
      'filevora.file.id': 'file_123',
      'filevora.tenant.id': 'tenant_1',
    };
    assert.deepEqual(spanAttributes(input, DEFAULTS, 'test'), {
      'filevora.file.id': 'file_123',
    });
    assert.deepEqual(
      spanAttributes(input, { ...DEFAULTS, recordIds: false }, 'test'),
      {},
    );
    assert.deepEqual(
      spanAttributes(input, { ...DEFAULTS, recordTenant: true }, 'test'),
      { 'filevora.file.id': 'file_123', 'filevora.tenant.id': 'tenant_1' },
    );
    // Metrics never carry ids; the tenant only with metricTenantAttribute.
    assert.deepEqual(
      metricAttributes(
        { ...input, 'filevora.upload.mode': 'direct' },
        { ...DEFAULTS, recordTenant: true },
        'test',
      ),
      { 'filevora.upload.mode': 'direct' },
    );
    assert.deepEqual(
      metricAttributes(
        input,
        { ...DEFAULTS, metricTenantAttribute: true },
        'test',
      ),
      { 'filevora.tenant.id': 'tenant_1' },
    );
  });

  test('value rules and redaction', () => {
    const out = spanAttributes(
      {
        'gen_ai.request.model': ['AKIA', 'ABCDEFGHIJKLMNOP'].join(''),
        'filevora.preset': 'My Holiday Photo.png',
        'filevora.upload.mode': 'carrier-pigeon',
        'filevora.bytes': 1.5,
        'filevora.duration_ms': Number.NaN,
        'filevora.job.attempt': 2,
        'filevora.delivery.range': 'yes' as never,
        'filevora.outcome': null,
        'filevora.file.kind': undefined,
        'error.type': '_OTHER',
      },
      DEFAULTS,
      'test',
    );
    assert.deepEqual(out, {
      'filevora.job.attempt': 2,
      'error.type': '_OTHER',
    });
    // An id-shaped value that matches a secret pattern is dropped, never
    // rewritten to `…[redacted]` (which would break the key's shape).
    assert.deepEqual(
      spanAttributes(
        {
          'messaging.message.id': ['wh_job_sk-', '0123456789abcdef'].join(''),
          'filevora.job.id': ['job_AKIA', 'ABCDEFGHIJKLMNOP'].join(''),
          'filevora.file.id': 'file_ok-123',
        },
        DEFAULTS,
        'test',
      ),
      { 'filevora.file.id': 'file_ok-123' },
    );
  });

  test('fileKindOf and statusClass', () => {
    assert.equal(fileKindOf('image/png'), 'image');
    assert.equal(fileKindOf('video/mp4'), 'video');
    assert.equal(fileKindOf('audio/mpeg'), 'audio');
    assert.equal(fileKindOf('application/pdf'), 'document');
    assert.equal(
      fileKindOf(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ),
      'document',
    );
    assert.equal(fileKindOf('text/csv'), 'text');
    assert.equal(fileKindOf('application/zip'), 'other');
    assert.equal(fileKindOf(null), 'other');
    assert.equal(statusClass(101), '1xx');
    assert.equal(statusClass(206), '2xx');
    assert.equal(statusClass(302), '3xx');
    assert.equal(statusClass(404), '4xx');
    assert.equal(statusClass(503), '5xx');
  });
});

describe('throwing providers never break an operation', () => {
  test('getTracer throws', async () => {
    const handle = handleWith({
      tracerProvider: {
        getTracer() {
          throw new Error('boom');
        },
      },
    });
    assert.equal(await handle.span('filevora.file.read', {}, () => 'ok'), 'ok');
    assert.equal(await handle.operation('file.read', {}, () => 'op'), 'op');
  });

  test('startSpan and span methods throw', async () => {
    const throwingSpan = {
      isRecording: () => true,
      setAttributes() {
        throw new Error('attr');
      },
      setAttribute() {
        throw new Error('attr');
      },
      addEvent() {
        throw new Error('event');
      },
      setStatus() {
        throw new Error('status');
      },
      recordException() {
        throw new Error('exception');
      },
      end() {
        throw new Error('end');
      },
      spanContext() {
        throw new Error('ctx');
      },
    };
    let startCalls = 0;
    const startThrows = handleWith({
      tracerProvider: {
        getTracer: () => ({
          startSpan() {
            startCalls += 1;
            throw new Error('start');
          },
        }),
      },
    });
    assert.equal(
      await startThrows.span('filevora.file.read', {}, () => 'ok'),
      'ok',
    );
    assert.equal(startCalls, 1);
    const methodsThrow = handleWith({
      tracerProvider: {
        getTracer: () => ({ startSpan: () => throwingSpan }),
      },
    });
    assert.equal(
      await methodsThrow.span(
        'filevora.file.read',
        { 'filevora.bytes': 1 },
        (span) => {
          span.set({ 'filevora.bytes': 2 });
          span.event('filevora.event.written', {});
          span.fail(fail('STORAGE_UNAVAILABLE'));
          return 'ok';
        },
      ),
      'ok',
    );
    const original = new Error('mine');
    await assert.rejects(
      methodsThrow.span('filevora.file.read', {}, () => {
        throw original;
      }),
      (thrown: unknown) => thrown === original,
    );
  });

  test('a throwing attribute thunk does not break the call', async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    const value = await handle.span(
      'filevora.file.read',
      () => {
        throw new Error('thunk');
      },
      () => 'ok',
    );
    assert.equal(value, 'ok');
  });
});

describe('carriers and links', () => {
  test('injectCarrier writes a fallback traceparent without a propagator', async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    let carrier: Record<string, string> | undefined;
    await handle.span('filevora.job.enqueue', {}, () => {
      carrier = handle.injectCarrier();
    });
    const [span] = tracing.spans();
    assert.ok(span && carrier);
    const { traceId, spanId } = span.spanContext();
    assert.equal(carrier.traceparent, `00-${traceId}-${spanId}-01`);
    const link = linkFromCarrier(carrier);
    assert.ok(link);
    assert.equal(link.traceId, traceId);
    assert.equal(link.spanId, spanId);
    assert.equal(link.traceFlags, 1);
  });

  test('injectCarrier keeps W3C trace context only: no baggage, no vendor headers', async () => {
    propagation.setGlobalPropagator(
      new CompositePropagator({
        propagators: [
          new W3CTraceContextPropagator(),
          new W3CBaggagePropagator(),
          {
            inject: (_ctx, carrier, setter) =>
              setter.set(carrier, 'x-vendor-trace', 'vendor'),
            extract: (ctx) => ctx,
            fields: () => ['x-vendor-trace'],
          },
        ],
      }),
    );
    try {
      const handle = handleWith({ tracerProvider: tracing.provider });
      const baggage = propagation.createBaggage({
        'user.email': { value: 'someone@example.com' },
      });
      let carrier: Record<string, string> | undefined;
      await context.with(
        propagation.setBaggage(context.active(), baggage),
        () =>
          handle.span('filevora.job.enqueue', {}, () => {
            carrier = handle.injectCarrier();
          }),
      );
      const [span] = tracing.spans();
      assert.ok(span && carrier);
      assert.deepEqual(Object.keys(carrier), ['traceparent']);
      assert.equal(
        carrier.traceparent,
        `00-${span.spanContext().traceId}-${span.spanContext().spanId}-01`,
      );
    } finally {
      propagation.disable();
    }
  });

  test('outside a span there is nothing to carry', () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    assert.equal(handle.injectCarrier(), undefined);
  });

  test('invalid carriers give no link', () => {
    const carriers: Array<Record<string, string> | undefined> = [
      undefined,
      {},
      { traceparent: 'garbage' },
      { traceparent: `00-${'0'.repeat(32)}-${'a'.repeat(16)}-01` },
      { traceparent: `00-${'a'.repeat(32)}-${'0'.repeat(16)}-01` },
      { traceparent: `01-${'a'.repeat(32)}-${'b'.repeat(16)}-01` },
    ];
    for (const carrier of carriers) {
      assert.equal(linkFromCarrier(carrier), null, JSON.stringify(carrier));
    }
  });
});

describe('setHttpRoute', () => {
  test('sets http.route on the host span only', async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    const host = tracing.provider.getTracer('host');
    const server = host.startSpan('GET', { kind: SpanKind.SERVER });
    await context.with(trace.setSpan(ROOT_CONTEXT, server), async () => {
      handle.setHttpRoute('/api/files/uploads/:uploadId');
      await handle.operation('upload.read', {}, () => {
        handle.setHttpRoute('/should/not/apply');
      });
    });
    server.end();
    const hostSpan = tracing.spans().find((span) => span.name === 'GET');
    const opSpan = tracing
      .spans()
      .find((span) => span.name === 'filevora.upload.read');
    assert.ok(hostSpan && opSpan);
    assert.equal(
      hostSpan.attributes['http.route'],
      '/api/files/uploads/:uploadId',
    );
    assert.equal(opSpan.attributes['http.route'], undefined);
  });

  test('a known non-SERVER active span never gets http.route', async () => {
    const handle = handleWith({ tracerProvider: tracing.provider });
    const middleware = tracing.provider
      .getTracer('host')
      .startSpan('middleware', { kind: SpanKind.INTERNAL });
    context.with(trace.setSpan(ROOT_CONTEXT, middleware), () => {
      handle.setHttpRoute('/api/files/uploads');
    });
    middleware.end();
    const [span] = tracing.spans();
    assert.equal(span?.attributes['http.route'], undefined);
  });
});

test('flushTelemetry resolves within the timeout when forceFlush hangs', async () => {
  let flushCalls = 0;
  trace.setGlobalTracerProvider({
    getTracer: () => trace.getTracer('noop'),
    forceFlush: () => {
      flushCalls += 1;
      return new Promise<void>(() => {});
    },
  } as never);
  // flushTelemetry's timeout timer is unref'd on purpose (it must never
  // keep a host process alive). With a forceFlush that never settles,
  // nothing else holds the event loop here, and Node 22's test runner
  // then cancels the file ("Promise resolution is still pending but the
  // event loop has already resolved"). A ref'd timer stands in for the
  // host's own handles while the flush times out.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const started = Date.now();
    await flushTelemetry(100);
    assert.ok(Date.now() - started < 1000);
    assert.equal(flushCalls, 1);
  } finally {
    clearInterval(keepAlive);
    trace.disable();
  }
});

test('flushTelemetry flushes the meter provider too and survives a throwing or rejecting forceFlush', async () => {
  const calls: string[] = [];
  trace.setGlobalTracerProvider({
    getTracer: () => trace.getTracer('noop'),
    forceFlush: () => {
      calls.push('tracer');
      throw new Error('sync boom');
    },
  } as never);
  metrics.setGlobalMeterProvider({
    getMeter: () => metrics.getMeter('noop'),
    forceFlush: () => {
      calls.push('meter');
      return Promise.reject(new Error('async boom'));
    },
  } as never);
  try {
    await flushTelemetry(1000);
    assert.deepEqual(calls.sort(), ['meter', 'tracer']);
  } finally {
    trace.disable();
    metrics.disable();
  }
});

describe('catalog', () => {
  test('every route operation has an operation span', () => {
    const names = new Set<string>(TELEMETRY_SPANS.map((span) => span.name));
    for (const operation of new Set(HTTP_ROUTES.map((r) => r.operation))) {
      assert.ok(names.has(`filevora.${operation}`), operation);
    }
  });

  test('real route names, operations, and preset names pass the value rules', () => {
    for (const route of HTTP_ROUTES) {
      assert.deepEqual(
        spanAttributes(
          {
            'filevora.route': route.name,
            'filevora.operation': route.operation,
          },
          DEFAULTS,
          'test',
        ),
        { 'filevora.route': route.name, 'filevora.operation': route.operation },
        route.name,
      );
    }
    for (const preset of BUILTIN_PRESETS) {
      assert.equal(
        spanAttributes({ 'filevora.preset': preset.name }, DEFAULTS, 'test')[
          'filevora.preset'
        ],
        preset.name,
      );
    }
  });

  test('tenant ids: host formats kept when enabled, free text dropped', () => {
    const settings = { ...DEFAULTS, recordTenant: true };
    for (const tenant of [
      'tenant_1',
      'org:42',
      'acme.example.com',
      '3f2b8c1e-8d4f-4f7e-9a7b-2c1d0e9f8a7b',
    ]) {
      assert.equal(
        spanAttributes({ 'filevora.tenant.id': tenant }, settings, 'test')[
          'filevora.tenant.id'
        ],
        tenant,
      );
    }
    for (const tenant of [
      'Acme Corp',
      'jane@example.com',
      'a/b',
      'x'.repeat(129),
    ]) {
      assert.deepEqual(
        spanAttributes({ 'filevora.tenant.id': tenant }, settings, 'test'),
        {},
        tenant,
      );
    }
  });

  test('metrics match the documented table (name, instrument, unit, attributes, buckets)', () => {
    const long = [
      0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300,
      600, 1800, 3600, 7200, 14400,
    ];
    const storage = [
      0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
      30, 60,
    ];
    const size = [
      1024, 10240, 102400, 1048576, 10485760, 52428800, 104857600, 524288000,
      1073741824, 5368709120, 10737418240,
    ];
    const f = (key: string) => `filevora.${key}`;
    const expected = [
      [
        'upload.count',
        'counter',
        '{upload}',
        ['upload.mode', 'outcome', 'error.code'],
      ],
      ['upload.size', 'histogram', 'By', ['upload.mode', 'file.kind'], size],
      ['upload.duration', 'histogram', 's', ['upload.mode', 'outcome'], long],
      ['job.count', 'counter', '{job}', ['job.type', 'outcome', 'error.code']],
      ['job.duration', 'histogram', 's', ['job.type', 'outcome'], long],
      ['job.wait', 'histogram', 's', ['job.type'], long],
      [
        'job.attempts',
        'histogram',
        '{attempt}',
        ['job.type'],
        [1, 2, 3, 4, 5, 10, 20],
      ],
      ['queue.depth', 'observableGauge', '{job}', ['queue.state']],
      [
        'processing.step.duration',
        'histogram',
        's',
        ['processing.step', 'outcome'],
        long,
      ],
      [
        'delivery.count',
        'counter',
        '{request}',
        ['delivery.kind', 'status_class'],
      ],
      ['delivery.bytes', 'counter', 'By', ['delivery.kind']],
      [
        'storage.operation.duration',
        'histogram',
        's',
        ['storage.operation', 'outcome'],
        storage,
      ],
      [
        'webhook.delivery.count',
        'counter',
        '{delivery}',
        ['outcome', 'status_class'],
      ],
      [
        'quota.rejections',
        'counter',
        '{rejection}',
        ['upload.mode', 'quota.source'],
      ],
      [
        'dedup.hits',
        'counter',
        '{hit}',
        ['dedup.mode', 'dedup.scope', 'dedup.outcome'],
      ],
      [
        'dedup.saved_bytes',
        'counter',
        'By',
        ['dedup.mode', 'dedup.scope', 'dedup.outcome'],
      ],
      [
        'trash.operations',
        'counter',
        '{operation}',
        ['trash.operation', 'trash.reason'],
      ],
      [
        'bulk.items',
        'counter',
        '{item}',
        ['bulk.operation', 'bulk.mode', 'outcome'],
      ],
      [
        'bulk.duration',
        'histogram',
        's',
        ['bulk.operation', 'bulk.mode', 'outcome'],
        long,
      ],
      ['archive.count', 'counter', '{file}', ['outcome']],
      ['archive.bytes', 'counter', 'By', ['outcome']],
      ['archive.duration', 'histogram', 's', ['outcome'], long],
      ['placeholder.duration', 'histogram', 's', ['outcome'], long],
      [
        'smart_crop.duration',
        'histogram',
        's',
        ['smart_crop.detector', 'outcome'],
        long,
      ],
      [
        'smart_crop.count',
        'counter',
        '{run}',
        ['smart_crop.detector', 'outcome'],
      ],
      ['events.written', 'counter', '{event}', ['event.type']],
      [
        'mcp.tool.calls',
        'counter',
        '{call}',
        ['mcp.tool', 'mcp.transport', 'outcome', 'error.code'],
      ],
      [
        'mcp.limit.unavailable',
        'counter',
        '{decision}',
        ['mcp.limit', 'mcp.limit.decision', 'mcp.transport'],
      ],
    ] as const;
    assert.deepEqual(
      TELEMETRY_METRICS.map((metric) => ({
        name: metric.name,
        instrument: metric.instrument,
        unit: metric.unit,
        attributes: [...metric.attributes],
        buckets: metric.buckets ? [...metric.buckets] : undefined,
      })),
      expected.map(([name, instrument, unit, attributes, buckets]) => ({
        name: f(name),
        instrument,
        unit,
        attributes: attributes.map(f),
        buckets: buckets ? [...buckets] : undefined,
      })),
    );
    for (const metric of TELEMETRY_METRICS) {
      const buckets = metric.buckets ?? [];
      for (let i = 1; i < buckets.length; i += 1) {
        assert.ok(buckets[i]! > buckets[i - 1]!, `${metric.name} ascending`);
      }
    }
  });

  test('names are unique, units are UCUM, attributes exist', () => {
    const spanNames = TELEMETRY_SPANS.map((span) => span.name);
    assert.equal(new Set(spanNames).size, spanNames.length);
    const metricNames = TELEMETRY_METRICS.map((metric) => metric.name);
    assert.equal(new Set(metricNames).size, metricNames.length);
    assert.equal(metricNames.length, 28);
    const keys = TELEMETRY_ATTRIBUTES.map((attr) => attr.key);
    assert.equal(new Set(keys).size, keys.length);
    const known = new Map(TELEMETRY_ATTRIBUTES.map((attr) => [attr.key, attr]));
    for (const metric of TELEMETRY_METRICS) {
      assert.match(metric.unit, /^(?:s|By|\{[a-z]+\})$/, metric.name);
      for (const key of metric.attributes) {
        assert.equal(
          known.get(key as never)?.metrics,
          true,
          `${metric.name} ${key}`,
        );
      }
      if (metric.instrument === 'histogram') {
        assert.ok(metric.buckets && metric.buckets.length > 0, metric.name);
      }
    }
    for (const span of TELEMETRY_SPANS) {
      assert.match(span.name, /^filevora\.[a-z][a-zA-Z0-9._]+$/);
      for (const key of span.attributes) {
        assert.equal(
          known.get(key as never)?.spans,
          true,
          `${span.name} ${key}`,
        );
      }
    }
    for (const event of TELEMETRY_SPAN_EVENTS) {
      for (const key of event.attributes) {
        assert.equal(known.get(key as never)?.spans, true, key);
      }
    }
    for (const attr of TELEMETRY_ATTRIBUTES) {
      if (attr.gate === 'recordIds')
        assert.equal(attr.metrics, false, attr.key);
    }
  });
});

describe('telemetry config', () => {
  test('env vars are experimental and map to telemetry options', () => {
    const keys = Object.entries(ENV_OPTION_MAP).filter(
      ([key]) =>
        key.startsWith('FILEVORA_OTEL_') || key === 'FILEVORA_TELEMETRY_SETUP',
    );
    assert.equal(keys.length, 7);
    for (const [key, entry] of keys) {
      assert.equal(entry.experimental, true, key);
      assert.match(entry.option, /^telemetry\./);
    }
    const resolved = resolveConfig(
      {},
      {
        ...BASE_ENV,
        FILEVORA_OTEL_ENABLED: 'false',
        FILEVORA_OTEL_RECORD_IDS: '0',
        FILEVORA_OTEL_RECORD_TENANT: '1',
        FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE: 'true',
        FILEVORA_OTEL_SEGMENT_SPANS: 'true',
        FILEVORA_OTEL_PROPAGATE_WEBHOOKS: 'true',
        FILEVORA_TELEMETRY_SETUP: './otel-setup.mjs',
      },
    );
    assert.deepEqual(resolved.telemetry, {
      enabled: false,
      recordIds: false,
      recordTenant: true,
      metricTenantAttribute: true,
      segmentSpans: true,
      propagateWebhooks: true,
      setupModule: './otel-setup.mjs',
    });
  });

  test('defaults', () => {
    const resolved = resolveConfig({}, BASE_ENV);
    assert.deepEqual(resolved.telemetry, DEFAULTS);
    for (const [key, entry] of Object.entries(ENV_OPTION_MAP)) {
      if (!entry.option.startsWith('telemetry.')) continue;
      const leaf = entry.option.slice('telemetry.'.length);
      const actual = (resolved.telemetry as unknown as Record<string, unknown>)[
        leaf
      ];
      assert.equal(actual ?? null, entry.default, key);
    }
  });

  test('providers are kept, redacted, and never forwarded to the worker', () => {
    const meters = memoryMetrics();
    const resolved = resolveConfig(
      {
        telemetry: {
          tracerProvider: tracing.provider,
          meterProvider: meters.provider,
          setupModule: './otel-setup.mjs',
        },
      },
      BASE_ENV,
    );
    assert.equal(resolved.telemetry.tracerProvider, tracing.provider);
    assert.equal(resolved.telemetry.meterProvider, meters.provider);
    const redacted = redactConfig(resolved) as {
      telemetry: Record<string, unknown>;
    };
    assert.equal(redacted.telemetry.tracerProvider, '[provider]');
    assert.equal(redacted.telemetry.meterProvider, '[provider]');
    assert.equal(resolved.telemetry.tracerProvider, tracing.provider);

    const options = workerConfigOptions(resolved);
    assert.deepEqual(options.telemetry, {
      ...DEFAULTS,
      setupModule: path.resolve('./otel-setup.mjs'),
    });
    const json = JSON.parse(JSON.stringify(options)) as {
      telemetry: Record<string, unknown>;
    };
    assert.deepEqual(json.telemetry, options.telemetry);
    assert.equal(json.telemetry.tracerProvider, undefined);

    // A file: URL reaches the worker unchanged; an absolute path stays absolute.
    for (const setupModule of [
      pathToFileURL(path.resolve('otel-setup.mjs')).href,
      path.resolve('nested', 'otel-setup.mjs'),
    ]) {
      const forwarded = workerConfigOptions(
        resolveConfig({ telemetry: { setupModule } }, BASE_ENV),
      );
      assert.equal(forwarded.telemetry?.setupModule, setupModule);
    }
  });

  test('invalid providers fail validation', () => {
    assert.throws(
      () =>
        resolveConfig({ telemetry: { tracerProvider: {} as never } }, BASE_ENV),
      (error: unknown) =>
        (error as { code?: string }).code === 'INVALID_CONFIG',
    );
  });
});
