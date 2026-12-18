import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import { ENV_OPTION_MAP } from '../dist/config/schema.js';
import { TELEMETRY_METRICS } from '../dist/telemetry/catalog.js';

/**
 * Step 07a: doc honesty for observability (ADR 0037). The guide lists every
 * metric with the catalog's instrument and unit and every telemetry variable,
 * the doctor codes are documented, and the host redaction example in the
 * guide really removes delivery tokens and client paths.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '..', '..', '..');
const read = (rel: string) => readFileSync(path.join(REPO, rel), 'utf8');

/** Doctor checks live beside the barrel. Codes must stay documented wherever they are declared. */
function diagnosticsSource(): string {
  const root = path.join(REPO, 'packages/filevora/src/diagnostics');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts'))
        files.push(readFileSync(full, 'utf8'));
    }
  };
  walk(root);
  return files.join('\n');
}

const guide = read('docs/observability.md');
const agentGuide = read('docs/agents/observability.md');

const INSTRUMENT_LABEL: Record<string, string> = {
  counter: 'counter',
  histogram: 'histogram',
  observableGauge: 'observable gauge',
};

test('the guide lists every catalog metric with its instrument and unit', () => {
  const rows = new Map<string, { instrument: string; unit: string }>();
  for (const match of guide.matchAll(
    /^\| `(filevora\.[a-z_.]+)` \| ([a-z ]+) \| `([^`]+)` \|/gm,
  )) {
    rows.set(match[1] as string, {
      instrument: match[2] as string,
      unit: match[3] as string,
    });
  }
  assert.deepEqual(
    [...rows.keys()].sort(),
    TELEMETRY_METRICS.map((metric) => metric.name).sort(),
    'docs/observability.md metric table must list exactly the catalog metrics',
  );
  for (const metric of TELEMETRY_METRICS) {
    assert.deepEqual(
      rows.get(metric.name),
      { instrument: INSTRUMENT_LABEL[metric.instrument], unit: metric.unit },
      `${metric.name}: instrument or unit differs from the catalog`,
    );
  }
});

test('the guides name every telemetry environment variable', () => {
  const vars = Object.entries(ENV_OPTION_MAP)
    .filter(([, spec]) => spec.option.startsWith('telemetry.'))
    .map(([key]) => key);
  assert.ok(vars.includes('FILEVORA_OTEL_ENABLED'));
  assert.ok(vars.includes('FILEVORA_TELEMETRY_SETUP'));
  for (const key of vars) {
    assert.ok(
      ENV_OPTION_MAP[key as keyof typeof ENV_OPTION_MAP].experimental,
      `${key} must be experimental`,
    );
    assert.match(guide, new RegExp(`\`${key}\``), `guide misses ${key}`);
    assert.match(
      agentGuide,
      new RegExp(`\\b${key}\\b`),
      `agent guide misses ${key}`,
    );
  }
});

test('every otel doctor code is documented in the guide and the doctor reference', () => {
  const source = diagnosticsSource();
  const codes = [...new Set(source.match(/DOCTOR_OTEL_[A-Z_]+/g) ?? [])];
  assert.ok(codes.length >= 5, 'expected the five DOCTOR_OTEL_* codes');
  const doctorDoc = read('docs/agents/doctor.md');
  for (const code of codes) {
    assert.ok(guide.includes(code), `docs/observability.md misses ${code}`);
    assert.ok(doctorDoc.includes(code), `docs/agents/doctor.md misses ${code}`);
  }
});

test('the generated telemetry reference renders patterns literally', () => {
  // A string replacement in the marker writer once expanded `$'` and `` $` ``
  // inside the attribute patterns, which end in `$`.
  const reference = read('docs/reference/telemetry.md');
  assert.equal(reference.match(/^# Telemetry Reference/gm)?.length, 1);
  assert.match(
    reference,
    /\| `filevora\.file\.id` \| string \| spans \| `recordIds` \| `\^\[A-Za-z0-9_-\]\{1,64\}\$` \|/,
  );
});

test('configuration, ADR, and guides link each other', () => {
  const configuration = read('docs/configuration.md');
  assert.match(
    configuration,
    /\]\(\.\.\/adr\/0037-observability-opentelemetry\.md\)/,
  );
  assert.match(configuration, /\]\(observability\.md\)/);
  const adr = read('adr/0037-observability-opentelemetry.md');
  for (let index = 1; index <= 19; index += 1) {
    assert.match(
      adr,
      new RegExp(`^### D${index}\\. `, 'm'),
      `ADR misses D${index}`,
    );
  }
  assert.match(guide, /\]\(\.\.\/adr\/0037-observability-opentelemetry\.md\)/);
  assert.match(agentGuide, /\]\(\.\.\/observability\.md\)/);
});

function exampleBlock(marker: string): string {
  const block = [...guide.matchAll(/```js\n([\s\S]*?)```/g)]
    .map((match) => match[1] as string)
    .find((code) => code.startsWith(marker));
  assert.ok(
    block,
    `docs/observability.md has no js block starting with ${marker}`,
  );
  return block;
}

test('the guide NodeSDK examples use the current option names', () => {
  // Current @opentelemetry/sdk-node silently ignores `metricReader`
  // (singular), so a copied example would lose its reader without an error.
  // SDK 3.x span processors take an options object, not a positional
  // exporter. These were run by hand against sdk-node 0.302 (07a review).
  const sdkBlocks = [...guide.matchAll(/```js\n([\s\S]*?)```/g)]
    .map((match) => match[1] as string)
    .filter((code) => code.includes('new NodeSDK('));
  assert.ok(sdkBlocks.length >= 2, 'expected the setup and redaction setups');
  for (const code of sdkBlocks) {
    assert.doesNotMatch(code, /\bmetricReader\s*:/);
    assert.match(code, /metricReaders:\s*\[/);
    assert.doesNotMatch(code, /@opentelemetry\/sdk-trace-base/);
    assert.doesNotMatch(code, /new (?:Batch|Simple)SpanProcessor\(new /);
  }
});

test('the redaction processor from the guide removes tokens and client paths', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-redact-'));
  try {
    const file = path.join(dir, 'redact-filevora.mjs');
    writeFileSync(file, exampleBlock('// redact-filevora.mjs'));
    const module = (await import(pathToFileURL(file).href)) as {
      RedactFilevoraProcessor: new () => SpanProcessor;
    };
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [
        new module.RedactFilevoraProcessor(),
        new SimpleSpanProcessor({ exporter }),
      ],
    });
    const tracer = provider.getTracer('host');
    const token = 'v1.SECRETTOKENabcdefghijklmnop.sig';
    tracer
      .startSpan(`GET /api/files/content/${token}`, {
        kind: 1,
        attributes: {
          'url.path': `/api/files/content/${token}`,
          'http.target': `/api/files/content/hls/${token}/720p/seg_00001.m4s`,
          'url.full': `https://app.example/api/files/content/${token}?download=1`,
          'http.method': 'GET',
        },
      })
      .end();
    tracer
      .startSpan('PUT', {
        kind: 2,
        attributes: {
          'url.full':
            'https://bucket.s3.example/0a1b2c3d/file_SECRETKEY_v1.png?x-id=PutObject',
          'url.path': '/0a1b2c3d/file_SECRETKEY_v1.png',
          'url.query': 'x-id=PutObject',
          'server.address': 'bucket.s3.example',
        },
      })
      .end();
    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    assert.equal(spans.length, 2);
    const dump = JSON.stringify(
      spans.map((span) => ({ name: span.name, attributes: span.attributes })),
    );
    assert.doesNotMatch(dump, /SECRETTOKEN|SECRETKEY|0a1b2c3d/);
    const [server, client] = spans;
    assert.equal(server?.name, 'GET /api/files/content/:token');
    assert.equal(server?.attributes['url.path'], '/api/files/content/:token');
    assert.equal(
      server?.attributes['http.target'],
      '/api/files/content/hls/:token/720p/seg_00001.m4s',
    );
    assert.equal(server?.attributes['http.method'], 'GET');
    assert.equal(client?.attributes['url.full'], 'https://bucket.s3.example');
    assert.equal(client?.attributes['url.path'], '[redacted]');
    assert.equal(client?.attributes['server.address'], 'bucket.s3.example');
    await provider.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
