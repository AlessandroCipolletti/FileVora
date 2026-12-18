import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, test } from 'node:test';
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
import { fail } from '../dist/errors/error.js';
import { HTTP_ROUTES } from '../dist/http/route-table.js';
import { BUILTIN_PRESETS } from '../dist/presets/catalog.js';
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
import { flushTelemetry, linkFromCarrier } from '../dist/telemetry/index.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { memoryMetrics } from './telemetry-helpers.ts';
import { DEFAULTS, handleWith, tracing } from './telemetry-module-helpers.ts';

const BASE_ENV = {
  FILEVORA_ENV: 'test',
  FILEVORA_DATABASE_URL: 'sqlite://./telemetry-config.sqlite',
  REDIS_URL: 'redis://127.0.0.1:6379',
  FILEVORA_S3_BUCKET: 'telemetry-config',
};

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
