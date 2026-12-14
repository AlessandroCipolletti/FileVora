import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import {
  TELEMETRY_ATTRIBUTES,
  TELEMETRY_METRICS,
  TELEMETRY_SCOPE,
  TELEMETRY_SPAN_EVENTS,
  TELEMETRY_SPANS,
} from '../dist/telemetry/catalog.js';
import { captureTelemetry } from '../dist/testing/index.js';
import { hasFfmpeg, runAllFlows, startFlowStack } from './telemetry-flows.ts';
import { collectEmittedNames, type MetricPoint } from './telemetry-helpers.ts';

/**
 * Step 06, prompt test 14: the manifest telemetry catalog (`filevora manifest
 * --json`, `catalog.telemetry`) is generated from `src/telemetry/catalog.ts`,
 * the code emits nothing outside it, and the docs region lists it.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(here, '..');
const REPO = path.resolve(PACKAGE_DIR, '..', '..');
const BIN = path.join(PACKAGE_DIR, 'bin', 'filevora.js');
const hasRedis = Boolean(process.env.REDIS_URL);

interface CatalogJson {
  scope: string;
  experimental: boolean;
  spans: Array<{ name: string; kind: string; attributes: string[] }>;
  spanEvents: Array<{ name: string; attributes: string[] }>;
  metrics: Array<{
    name: string;
    unit: string;
    instrument: string;
    attributes: string[];
  }>;
  attributes: Array<{ key: string; pattern?: string; values?: string[] }>;
}

/** The catalog module as plain JSON: RegExp patterns become their source. */
function expectedCatalog(): unknown {
  return JSON.parse(
    JSON.stringify(
      {
        scope: TELEMETRY_SCOPE.name,
        experimental: true,
        spans: TELEMETRY_SPANS,
        spanEvents: TELEMETRY_SPAN_EVENTS,
        metrics: TELEMETRY_METRICS,
        attributes: TELEMETRY_ATTRIBUTES,
      },
      (_key, value: unknown) =>
        value instanceof RegExp ? value.source : value,
    ),
  );
}

async function manifestFromCli(): Promise<{
  catalog: { telemetry: CatalogJson };
}> {
  const child = spawn(process.execPath, [BIN, 'manifest', '--json'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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
  return JSON.parse(stdout) as { catalog: { telemetry: CatalogJson } };
}

test('filevora manifest --json exposes catalog.telemetry equal to the catalog module', async () => {
  const manifest = await manifestFromCli();
  const telemetry = manifest.catalog.telemetry;
  assert.deepEqual(telemetry, expectedCatalog());
  assert.equal(telemetry.scope, 'filevora');
  assert.equal(telemetry.experimental, true);
  // Patterns survive as strings (JSON.stringify of a RegExp would be `{}`).
  const tenant = telemetry.attributes.find(
    (item) => item.key === 'filevora.tenant.id',
  );
  assert.equal(typeof tenant?.pattern, 'string');
  assert.ok(new RegExp(tenant!.pattern!).test('org:42'));
  // The repository copy is the same generated file.
  const committed = JSON.parse(
    readFileSync(path.join(REPO, 'docs/agents/capabilities.json'), 'utf8'),
  ) as { catalog: { telemetry: unknown } };
  assert.deepEqual(committed.catalog.telemetry, telemetry);
});

test('docs/reference/telemetry.md lists every span, metric, and attribute from the catalog', () => {
  const doc = readFileSync(
    path.join(REPO, 'docs/reference/telemetry.md'),
    'utf8',
  );
  const start = doc.indexOf('<!-- telemetry-catalog:start -->');
  const end = doc.indexOf('<!-- telemetry-catalog:end -->');
  assert.ok(start >= 0 && end > start, 'generated region present');
  const region = doc.slice(start, end);
  for (const metric of TELEMETRY_METRICS) {
    assert.ok(region.includes(`\`${metric.name}\``), metric.name);
    assert.ok(region.includes(`\`${metric.unit}\``), metric.unit);
  }
  for (const span of TELEMETRY_SPANS) {
    assert.ok(region.includes(`\`${span.name}\``), span.name);
  }
  for (const attribute of TELEMETRY_ATTRIBUTES) {
    assert.ok(region.includes(`\`${attribute.key}\``), attribute.key);
  }
});

test(
  'what the code emits is declared in the manifest catalog, and the core set is emitted',
  { skip: !hasRedis && 'needs REDIS_URL', timeout: 240_000 },
  async () => {
    const { catalog } = await manifestFromCli();
    const declared = catalog.telemetry;
    const spans = new Map(declared.spans.map((span) => [span.name, span]));
    const events = new Map(
      declared.spanEvents.map((event) => [event.name, event]),
    );
    const metrics = new Map(
      declared.metrics.map((metric) => [metric.name, metric]),
    );
    const attributes = new Set(declared.attributes.map((item) => item.key));

    // Global too: the in-process worker uses the global providers.
    const tel = await captureTelemetry({ global: true });
    let captured;
    try {
      const stack = await startFlowStack({
        tracerProvider: tel.tracerProvider,
        meterProvider: tel.meterProvider,
      });
      try {
        await runAllFlows(stack, { hls: hasFfmpeg });
      } finally {
        await stack.close();
      }
      captured = { spans: tel.spans(), metrics: await tel.metrics() };
    } finally {
      await tel.stop();
    }
    const ours = captured.spans.filter((span) => span.scope === 'filevora');
    const metricList = captured.metrics.filter(
      (metric) => metric.scope === 'filevora',
    );
    const points: MetricPoint[] = metricList.flatMap((metric) =>
      metric.points.map((point) => ({
        name: metric.name,
        unit: metric.unit,
        attributes: point.attributes,
      })),
    );
    const emitted = collectEmittedNames(
      ours as unknown as ReadableSpan[],
      points,
    );

    for (const span of ours) {
      const spec = spans.get(span.name);
      assert.ok(spec, `span ${span.name} is in catalog.telemetry.spans`);
      assert.equal(span.kind, spec.kind, `${span.name} kind`);
      for (const key of Object.keys(span.attributes)) {
        assert.ok(
          spec.attributes.includes(key),
          `${span.name} attribute ${key} is in its catalog list`,
        );
      }
      for (const event of span.events) {
        if (event.name === 'exception') continue;
        const eventSpec = events.get(event.name);
        assert.ok(eventSpec, `span event ${event.name} is in the catalog`);
        for (const key of Object.keys(event.attributes)) {
          assert.ok(eventSpec.attributes.includes(key), `${event.name} ${key}`);
        }
      }
    }
    for (const metric of metricList) {
      const spec = metrics.get(metric.name);
      assert.ok(spec, `metric ${metric.name} is in catalog.telemetry.metrics`);
      assert.equal(metric.unit, spec.unit, `${metric.name} unit`);
      for (const point of metric.points) {
        for (const key of Object.keys(point.attributes)) {
          assert.ok(
            spec.attributes.includes(key) || key === 'filevora.tenant.id',
            `${metric.name} attribute ${key} is in its catalog list`,
          );
        }
      }
    }
    for (const key of [
      ...emitted.spanAttributes,
      ...emitted.metricAttributes,
    ]) {
      if (key.startsWith('exception.')) continue;
      assert.ok(attributes.has(key), `attribute ${key} is in the catalog`);
    }
    const coreSpans = [
      'filevora.upload.create',
      'filevora.upload.complete',
      'filevora.upload.sniff',
      'filevora.job.process',
      'filevora.processing.sharp',
      'filevora.storage.put',
      'filevora.delivery.serve',
      'filevora.delivery.sign',
      'filevora.events.read',
      'filevora.file.trash',
      'filevora.webhook.deliver',
    ];
    for (const name of coreSpans) {
      assert.ok(emitted.spans.includes(name), `core span ${name} emitted`);
    }
    assert.ok(emitted.spanEvents.includes('filevora.event.written'));
    const coreMetrics = [
      'filevora.upload.count',
      'filevora.upload.size',
      'filevora.upload.duration',
      'filevora.job.count',
      'filevora.job.duration',
      'filevora.processing.step.duration',
      'filevora.storage.operation.duration',
      'filevora.delivery.count',
      'filevora.events.written',
      'filevora.trash.operations',
      'filevora.webhook.delivery.count',
    ];
    for (const name of coreMetrics) {
      assert.ok(emitted.metrics.includes(name), `core metric ${name} emitted`);
    }
  },
);
