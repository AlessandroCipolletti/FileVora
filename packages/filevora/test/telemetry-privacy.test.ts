import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { metrics, propagation, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import type { FilesOptions } from '../dist/config/schema.js';
import { ERROR_CATALOG } from '../dist/errors/catalog.js';
import {
  TELEMETRY_ATTRIBUTES,
  TELEMETRY_METRICS,
  TELEMETRY_SPAN_EVENTS,
  TELEMETRY_SPANS,
} from '../dist/telemetry/catalog.js';
import {
  forbiddenValues,
  hasBinaryStubs,
  hasFfmpeg,
  leakForms,
  runAllFlows,
  SECRETS,
  startFlowStack,
  type FlowResult,
  type FlowStack,
} from './telemetry-flows.ts';
import {
  collectEmittedNames,
  installContextManager,
  memoryMetrics,
  memoryTracing,
  metricPoints,
  type MetricPoint,
} from './telemetry-helpers.ts';

/**
 * Step 05b, prompt tests 8 (privacy) and 9 (cardinality), plus catalog
 * coverage: every flow runs once with seeded secrets under in-memory tracer
 * and meter providers (explicit and global, so the in-process worker that
 * delivers webhooks and runs queued jobs is captured too) and a global W3C
 * propagator. The exported spans and metric points are then searched.
 */

const hasRedis = Boolean(process.env.REDIS_URL);
const SKIP = !hasRedis && 'needs REDIS_URL';
const SLOW = { skip: SKIP, timeout: 240_000 };

interface Captured {
  stack: FlowStack;
  result: FlowResult;
  spans: ReadableSpan[];
  points: MetricPoint[];
}

const QUEUE_DEPTH = 'filevora.queue.depth';

let restoreContext: () => void;

before(() => {
  restoreContext = installContextManager();
});

after(() => {
  restoreContext();
});

/** Run every flow with fresh global and explicit providers; the stack stays open for the caller. */
async function capture(
  telemetry: FilesOptions['telemetry'],
  hls: boolean,
): Promise<Captured & { close(): Promise<void> }> {
  const tracing = memoryTracing();
  const meters = memoryMetrics();
  trace.setGlobalTracerProvider(tracing.provider);
  metrics.setGlobalMeterProvider(meters.provider);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  const stack = await startFlowStack({
    tracerProvider: tracing.provider,
    meterProvider: meters.provider,
    ...telemetry,
  });
  const close = async () => {
    await stack.close();
    await tracing.shutdown();
    await meters.shutdown();
  };
  try {
    // The queue-depth gauge exists only while the worker runs: collect it
    // then (at most 10 s), and take every other point from the final collection.
    let depth: MetricPoint[] = [];
    const result = await runAllFlows(stack, {
      hls,
      duringWorker: async () => {
        const started = Date.now();
        while (depth.length === 0 && Date.now() - started < 10_000) {
          depth = metricPoints(await meters.collect()).filter(
            (point) => point.name === QUEUE_DEPTH,
          );
          if (depth.length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }
      },
    });
    const points = [
      ...metricPoints(await meters.collect()).filter(
        (point) => point.name !== QUEUE_DEPTH,
      ),
      ...depth,
    ];
    return { stack, result, spans: [...tracing.spans()], points, close };
  } catch (error) {
    await close();
    throw error;
  } finally {
    trace.disable();
    metrics.disable();
    propagation.disable();
  }
}

/** One record per span: everything an exporter sends except the resource. */
function spanRecords(spans: readonly ReadableSpan[]) {
  return spans.map((span) => ({
    name: span.name,
    attributes: span.attributes,
    status: span.status,
    events: span.events.map((event) => ({
      name: event.name,
      attributes: event.attributes ?? {},
    })),
    links: span.links.map((link) => ({ attributes: link.attributes ?? {} })),
  }));
}

/**
 * Fail with the first span or point that contains one of `values`, compared
 * case-insensitively (an upper- or lowercased copy is a leak too).
 */
function assertAbsent(
  values: readonly string[],
  spans: readonly ReadableSpan[],
  points: readonly MetricPoint[],
  what: string,
): void {
  const exported = [
    ...spanRecords(spans).map((record) => `span ${JSON.stringify(record)}`),
    ...points.map((point) => `metric ${JSON.stringify(point)}`),
  ];
  const lowered = exported.map((text) => text.toLowerCase());
  for (const value of values) {
    const needle = value.toLowerCase();
    const index = lowered.findIndex((text) => text.includes(needle));
    assert.equal(
      index,
      -1,
      `${what} ${JSON.stringify(value)} in ${exported[index]}`,
    );
  }
}

const SPAN_SPECS = new Map(TELEMETRY_SPANS.map((spec) => [spec.name, spec]));
const EVENT_SPECS = new Map(
  TELEMETRY_SPAN_EVENTS.map((spec) => [spec.name, spec]),
);
const METRIC_SPECS = new Map(
  TELEMETRY_METRICS.map((spec) => [spec.name, spec]),
);
const ATTRIBUTE_SPECS = new Map(
  TELEMETRY_ATTRIBUTES.map((spec) => [spec.key, spec]),
);
const CATALOG_MESSAGES = new Set(
  Object.values(ERROR_CATALOG as Record<string, { message: string }>).map(
    (entry) => entry.message,
  ),
);
const CORE_SPANS = [
  'filevora.upload.create',
  'filevora.upload.complete',
  'filevora.job.process',
  'filevora.storage.put',
  'filevora.delivery.serve',
  'filevora.events.read',
  'filevora.file.trash',
];
const CORE_METRICS = [
  'filevora.delivery.count',
  'filevora.upload.count',
  'filevora.job.count',
];
/** Tenants of the run: the principal's, and `system` for scheduled retention jobs. */
const TENANTS = new Set<string>([SECRETS.tenantId, 'system']);
/** Upper bound of distinct attribute sets per metric after every flow. */
const MAX_SERIES = 50;

/** A value obeys its catalog rule (enum or pattern). */
function catalogValue(key: string, value: unknown): boolean {
  const spec = ATTRIBUTE_SPECS.get(key as never);
  if (!spec) return false;
  if (typeof value !== 'string') return true;
  if ('values' in spec && spec.values) {
    return (spec.values as readonly string[]).includes(value);
  }
  if ('pattern' in spec && spec.pattern) return spec.pattern.test(value);
  return true;
}

/** Ids that must never be metric attribute values. */
function ids(result: FlowResult): Set<string> {
  return new Set([
    ...result.fileIds,
    ...result.jobIds,
    ...result.eventIds,
    ...result.uploadIds,
    SECRETS.ownerId,
  ]);
}

let base: (Captured & { close(): Promise<void> }) | undefined;

before(
  async () => {
    if (!hasRedis) return;
    base = await capture({}, hasFfmpeg);
  },
  { timeout: 240_000 },
);

after(async () => {
  await base?.close();
});

function captured(): Captured {
  assert.ok(base, 'the default run finished');
  return base;
}

test(
  'privacy (prompt test 8): no seeded secret, token, URL, or key in any span or metric',
  SLOW,
  () => {
    const { stack, result, spans, points } = captured();
    assert.ok(spans.length > 100, `spans exported: ${spans.length}`);
    assert.ok(points.length > 20, `metric points exported: ${points.length}`);
    assert.ok(
      result.tokens.length >= 4,
      `tokens seen: ${result.tokens.length}`,
    );
    assert.ok(result.objectKeys.length >= 5, 'object keys collected');
    assert.equal(result.hls, hasFfmpeg);
    // Positive control: the flows carried the secrets through Filevora.
    for (const secret of [
      SECRETS.fileName,
      SECRETS.textName,
      SECRETS.attrKey,
      SECRETS.attrValue,
      SECRETS.tagValue,
      SECRETS.descriptionText,
      SECRETS.tenantId,
    ]) {
      assert.ok(result.echoed.includes(secret), `a response carried ${secret}`);
    }
    if (hasFfmpeg) {
      assert.ok(result.steps.some(([step]) => step === 'hls.public.redirect'));
      assert.ok(spans.some((span) => span.name === 'filevora.hls.publish'));
    }
    assertAbsent(
      forbiddenValues(stack, result),
      spans,
      points,
      'forbidden value',
    );
    // `recordTenant` and `metricTenantAttribute` default to false.
    assertAbsent(leakForms(SECRETS.tenantId), spans, points, 'tenant id');
    for (const span of spans) {
      assert.equal(span.attributes['filevora.tenant.id'], undefined);
    }
    // Ids are recorded on spans (`recordIds`), so the run proves the search
    // would find a value that does reach telemetry.
    assert.ok(
      spans.some((span) =>
        result.fileIds.includes(String(span.attributes['filevora.file.id'])),
      ),
      'file ids are recorded on spans by default',
    );
  },
);

test(
  'privacy: status messages and exception events carry only catalog text',
  SLOW,
  () => {
    const { spans } = captured();
    let exceptions = 0;
    for (const span of spans) {
      const message = span.status.message ?? '';
      assert.ok(
        message === '' || CATALOG_MESSAGES.has(message),
        `${span.name} status message ${JSON.stringify(message)}`,
      );
      for (const event of span.events) {
        if (event.name !== 'exception') continue;
        exceptions += 1;
        const keys = Object.keys(event.attributes ?? {}).sort();
        assert.deepEqual(
          keys.filter(
            (key) => key !== 'exception.type' && key !== 'exception.message',
          ),
          [],
          `${span.name} exception keys ${keys.join(',')}`,
        );
        const text = String(event.attributes?.['exception.message'] ?? '');
        assert.ok(
          text === 'redacted' || CATALOG_MESSAGES.has(text),
          `${span.name} exception message ${JSON.stringify(text)}`,
        );
        assert.match(
          String(event.attributes?.['exception.type']),
          /^(?:[A-Z][A-Z0-9_]+|_OTHER)$/,
        );
      }
    }
    assert.ok(
      exceptions > 0,
      'the flows recorded failures (expired token, broken image)',
    );
  },
);

test(
  'catalog coverage: emitted names and keys are in the catalog; the core set is emitted',
  SLOW,
  () => {
    const { spans, points } = captured();
    const emitted = collectEmittedNames(spans, points);
    for (const name of emitted.spans) {
      assert.ok(
        SPAN_SPECS.has(name as never),
        `span ${name} is in TELEMETRY_SPANS`,
      );
    }
    for (const span of spans) {
      const spec = SPAN_SPECS.get(span.name as never);
      for (const key of Object.keys(span.attributes)) {
        assert.ok(
          spec?.attributes.includes(key),
          `${span.name} carries ${key} outside its catalog list`,
        );
        assert.ok(
          catalogValue(key, span.attributes[key]),
          `${span.name} ${key}=${String(span.attributes[key])}`,
        );
      }
      for (const event of span.events) {
        if (event.name === 'exception') continue;
        const eventSpec = EVENT_SPECS.get(event.name as never);
        assert.ok(eventSpec, `event ${event.name} is in TELEMETRY_SPAN_EVENTS`);
        for (const key of Object.keys(event.attributes ?? {})) {
          assert.ok(
            (eventSpec.attributes as readonly string[]).includes(key),
            `${event.name} ${key}`,
          );
        }
      }
      for (const link of span.links) {
        for (const key of Object.keys(link.attributes ?? {})) {
          assert.equal(
            key,
            'filevora.link.type',
            `${span.name} link key ${key}`,
          );
        }
      }
    }
    for (const name of emitted.metrics) {
      assert.ok(
        METRIC_SPECS.has(name as never),
        `metric ${name} is in TELEMETRY_METRICS`,
      );
    }
    for (const key of [
      ...emitted.spanAttributes,
      ...emitted.metricAttributes,
    ]) {
      if (key.startsWith('exception.')) continue;
      assert.ok(
        ATTRIBUTE_SPECS.has(key as never),
        `attribute ${key} is in TELEMETRY_ATTRIBUTES`,
      );
    }
    for (const name of CORE_SPANS) {
      assert.ok(emitted.spans.includes(name), `core span ${name} emitted`);
    }
    for (const name of CORE_METRICS) {
      assert.ok(emitted.metrics.includes(name), `core metric ${name} emitted`);
    }
    // Paths beyond the core set that the driver reaches with stubs: the
    // scanner, Poppler (a POSIX `pdftoppm` stub), the queue gauge.
    const extra = [
      'filevora.upload.scan',
      ...(hasBinaryStubs ? ['filevora.processing.poppler'] : []),
    ];
    for (const name of extra) {
      assert.ok(emitted.spans.includes(name), `span ${name} emitted`);
    }
    assert.ok(emitted.metrics.includes(QUEUE_DEPTH), 'queue depth observed');
    const scans = spans.filter((span) => span.name === 'filevora.upload.scan');
    assert.deepEqual(
      [
        ...new Set(
          scans.map((span) =>
            [
              span.attributes['filevora.outcome'],
              span.attributes['filevora.error.code'] ?? '',
            ].join(':'),
          ),
        ),
      ].sort(),
      ['failed:MALWARE_DETECTED', 'failed:MALWARE_SCAN_FAILED', 'succeeded:'],
    );
    // A job span names a synthesized transform preset (`pdf.pages` →
    // `pdf-stills`), which is not in the preset catalog.
    const presets = new Set(
      spans
        .filter((span) => span.name === 'filevora.job.process')
        .map((span) => span.attributes['filevora.preset']),
    );
    assert.ok(presets.has('pdf-stills'), `job presets: ${[...presets]}`);
  },
);

test(
  'cardinality (prompt test 9): metric points carry no ids and few attribute sets',
  SLOW,
  () => {
    const { result, points } = captured();
    const forbidden = ids(result);
    const series = new Map<string, Set<string>>();
    for (const point of points) {
      const spec = METRIC_SPECS.get(point.name as never);
      assert.ok(spec, point.name);
      assert.equal(point.unit, spec.unit, `${point.name} unit`);
      for (const [key, value] of Object.entries(point.attributes)) {
        assert.ok(
          (spec.attributes as readonly string[]).includes(key),
          `${point.name} carries ${key}`,
        );
        assert.ok(
          !forbidden.has(String(value)),
          `${point.name} ${key} is an id: ${String(value)}`,
        );
        assert.ok(
          catalogValue(key, value),
          `${point.name} ${key}=${String(value)} breaks its rule`,
        );
      }
      assert.equal(point.attributes['filevora.tenant.id'], undefined);
      const sets = series.get(point.name) ?? new Set<string>();
      sets.add(JSON.stringify(Object.entries(point.attributes).sort()));
      series.set(point.name, sets);
    }
    for (const [name, sets] of series) {
      assert.ok(
        sets.size <= MAX_SERIES,
        `${name}: ${sets.size} attribute sets`,
      );
    }
    // Request-time and worker-side (mode `transform`) quota rejections.
    const quota = points.filter(
      (point) => point.name === 'filevora.quota.rejections',
    );
    assert.deepEqual(
      quota.map((point) => point.attributes['filevora.upload.mode']).sort(),
      ['chunked', 'transform'],
    );
    assert.ok(
      quota.every(
        (point) => point.attributes['filevora.quota.source'] === 'policy',
      ),
    );
  },
);

test(
  'opt-ins: recordTenant puts the tenant only in filevora.tenant.id; metricTenantAttribute adds it to points',
  SLOW,
  async () => {
    const run = await capture(
      { recordTenant: true, metricTenantAttribute: true },
      false,
    );
    try {
      const { stack, result, spans, points } = run;
      assertAbsent(
        forbiddenValues(stack, result),
        spans,
        points,
        'forbidden value',
      );
      // The tenant appears, and only as the value of filevora.tenant.id.
      const tenantForms = leakForms(SECRETS.tenantId).map((form) =>
        form.toLowerCase(),
      );
      let tagged = 0;
      for (const record of spanRecords(spans)) {
        const attributes = { ...record.attributes };
        if (attributes['filevora.tenant.id'] !== undefined) {
          // The worker's retention scheduler job runs for tenant `system`.
          assert.ok(
            TENANTS.has(String(attributes['filevora.tenant.id'])),
            `${record.name} tenant ${String(attributes['filevora.tenant.id'])}`,
          );
          tagged += 1;
          delete attributes['filevora.tenant.id'];
        }
        const rest = JSON.stringify({ ...record, attributes }).toLowerCase();
        assert.ok(
          tenantForms.every((form) => !rest.includes(form)),
          `tenant outside filevora.tenant.id in ${record.name}`,
        );
      }
      assert.ok(tagged > 10, `spans with the tenant: ${tagged}`);
      const forbidden = ids(result);
      let withTenant = 0;
      for (const point of points) {
        const attributes = { ...point.attributes };
        if (attributes['filevora.tenant.id'] !== undefined) {
          assert.ok(
            TENANTS.has(String(attributes['filevora.tenant.id'])),
            `${point.name} tenant ${String(attributes['filevora.tenant.id'])}`,
          );
          withTenant += 1;
          delete attributes['filevora.tenant.id'];
        }
        for (const value of Object.values(attributes)) {
          assert.ok(
            !forbidden.has(String(value)),
            `${point.name} carries an id`,
          );
          const text = String(value).toLowerCase();
          assert.ok(
            tenantForms.every((form) => !text.includes(form)),
            point.name,
          );
        }
      }
      for (const name of [
        'filevora.upload.count',
        'filevora.job.count',
        'filevora.trash.operations',
        'filevora.events.written',
      ]) {
        assert.ok(
          points.some(
            (point) =>
              point.name === name &&
              point.attributes['filevora.tenant.id'] === SECRETS.tenantId,
          ),
          `${name} carries the tenant with the opt-in`,
        );
      }
      assert.ok(withTenant > 0);
    } finally {
      await run.close();
    }
  },
);
