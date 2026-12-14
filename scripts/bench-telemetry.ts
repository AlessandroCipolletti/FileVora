/**
 * Observability overhead benchmark (experimental feature, see
 * docs/benchmarks/observability.md).
 *
 * Three modes, each in its own child process so no global provider leaks
 * between them:
 *   absent  `@opentelemetry/*` unresolvable (the API-absent preload from the
 *           tests, `test/fixtures/block-otel.mjs`): a host without the peer.
 *   api     `@opentelemetry/api` installed, no SDK registered (the default
 *           when the API arrives transitively).
 *   sdk     SDK 3.x: `TracerProvider` with
 *           `ParentBasedSampler(TraceIdRatioBasedSampler(--sample))` and a
 *           `BatchSpanProcessor` on a no-op exporter, a `MeterProvider` with a
 *           `PeriodicExportingMetricReader` (60 s interval, no-op exporter),
 *           and the AsyncLocalStorage context manager.
 *
 * micro: `telemetryFor(config).span(...)` and the metric call-site pattern
 *        (`if (tel.metering) tel.count(...)`) in a tight loop, ns per call.
 * macro: `createTestFiles` (SQLite, in-process S3 emulator, sync processing)
 *        behind `createFilesHandler`: chunked PNG uploads (create, part,
 *        complete with the default image processing) and `/content/:token`
 *        deliveries, ops/s and p50/p95 latency.
 *
 * Runs are interleaved (absent, api, sdk, absent, ...) and the table shows
 * the median of `--runs` runs per mode.
 *
 * Run after `pnpm build`, with Redis (`pnpm services:up`), on an empty database:
 *   REDIS_URL=redis://127.0.0.1:16379/15 node --experimental-strip-types \
 *     scripts/bench-telemetry.ts [--mode all|absent|api|sdk] [--runs 5]
 *     [--iterations 100] [--deliveries 2000] [--micro 200000] [--sample 0.1]
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { cpus, platform, release, totalmem } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, '..', 'packages', 'filevora');
const dist = (rel: string) =>
  pathToFileURL(path.join(pkgDir, 'dist', rel)).href;

type Mode = 'absent' | 'api' | 'sdk';
const MODES: readonly Mode[] = ['absent', 'api', 'sdk'];

const USAGE = `Observability overhead benchmark (docs/benchmarks/observability.md).

Run after \`pnpm build\`, with Redis (\`pnpm services:up\`), on an empty database:
  REDIS_URL=redis://127.0.0.1:16379/15 node --experimental-strip-types scripts/bench-telemetry.ts [options]

Options:
  --mode all|absent|api|sdk  modes to run (default all)
  --runs <n>                 interleaved runs per mode, median reported (default 5)
  --micro <n>                calls per micro loop (default 200000)
  --iterations <n>           measured uploads per run (default 100)
  --deliveries <n>           measured deliveries per run (default 2000)
  --sample <ratio>           sdk mode root sampling ratio, 0..1 (default 0.1)
  --help                     print this text`;

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function positiveInt(name: string, fallback: number): number {
  const value = Number(flag(name) ?? fallback);
  if (!Number.isInteger(value) || value < 1) {
    console.error(`--${name} takes a positive integer.`);
    process.exit(2);
  }
  return value;
}

const options = {
  runs: positiveInt('runs', 5),
  iterations: positiveInt('iterations', 100),
  deliveries: positiveInt('deliveries', 2000),
  micro: positiveInt('micro', 200_000),
  sample: Number(flag('sample') ?? 0.1),
};
if (!(options.sample >= 0 && options.sample <= 1)) {
  console.error('--sample takes a ratio between 0 and 1.');
  process.exit(2);
}

interface Result {
  mode: Mode;
  telemetryActive: boolean;
  metering: boolean;
  microBaselineNs: number;
  microSpanNs: number;
  microCountNs: number;
  thunkCalls: number;
  uploadOps: number;
  uploadP50: number;
  uploadP95: number;
  deliveryOps: number;
  deliveryP50: number;
  deliveryP95: number;
}

// ---------------------------------------------------------------- child ----

const ORIGIN = 'http://bench.test';
const BASE = '/files';
const SETTINGS = {
  enabled: true,
  recordIds: true,
  recordTenant: false,
  metricTenantAttribute: false,
  segmentSpans: false,
  propagateWebhooks: false,
};

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return Number.NaN;
  const index = Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1);
  return sorted[Math.max(0, index)] ?? Number.NaN;
}

/** Registers the SDK globals the way a host setup module does. */
function installSdk(sample: number): () => Promise<void> {
  // Resolved from the package, whose devDependencies hold the SDK; the root
  // workspace does not depend on OpenTelemetry.
  const fromPackage = createRequire(path.join(pkgDir, 'package.json'));
  const otel = (name: string) => fromPackage(`@opentelemetry/${name}`);
  const api = otel('api');
  const traceSdk = otel('sdk-trace');
  const metricsSdk = otel('sdk-metrics');
  const { AsyncLocalStorageContextManager } = otel('context-async-hooks');
  const ok = { code: 0 };
  const spanExporter = {
    export: (_spans: unknown, done: (r: unknown) => void) => done(ok),
    shutdown: async () => {},
    forceFlush: async () => {},
  };
  const metricExporter = {
    export: (_metrics: unknown, done: (r: unknown) => void) => done(ok),
    shutdown: async () => {},
    forceFlush: async () => {},
  };
  const tracerProvider = new traceSdk.TracerProvider({
    sampler: new traceSdk.ParentBasedSampler({
      root: new traceSdk.TraceIdRatioBasedSampler(sample),
    }),
    spanProcessors: [
      new traceSdk.BatchSpanProcessor({ exporter: spanExporter }),
    ],
  });
  const meterProvider = new metricsSdk.MeterProvider({
    readers: [
      new metricsSdk.PeriodicExportingMetricReader({
        exporter: metricExporter,
        exportIntervalMillis: 60_000,
      }),
    ],
  });
  api.context.setGlobalContextManager(
    new AsyncLocalStorageContextManager().enable(),
  );
  api.trace.setGlobalTracerProvider(tracerProvider);
  api.metrics.setGlobalMeterProvider(meterProvider);
  return async () => {
    await tracerProvider.shutdown();
    await meterProvider.shutdown();
  };
}

async function runChild(mode: Mode): Promise<void> {
  const shutdownSdk = mode === 'sdk' ? installSdk(options.sample) : undefined;
  const { telemetryFor } = await import(dist('telemetry/index.js'));
  const { createTestFiles, samplePng } = await import(dist('testing/index.js'));
  const { createFilesHandler } = await import(dist('http/index.js'));

  // micro
  const tel = telemetryFor({ env: 'production', telemetry: SETTINGS });
  let thunkCalls = 0;
  const attrs = () => {
    thunkCalls += 1;
    return { 'filevora.count': 1 };
  };
  const body = () => 1;
  const warm = Math.min(20_000, options.micro);
  const bareSpan = async (fn: () => number) => fn();
  for (let i = 0; i < warm; i += 1) {
    await bareSpan(body);
    await tel.span('filevora.upload.assemble', attrs, body);
  }
  let t0 = performance.now();
  for (let i = 0; i < options.micro; i += 1) await bareSpan(body);
  const microBaselineNs = ((performance.now() - t0) * 1e6) / options.micro;
  thunkCalls = 0;
  t0 = performance.now();
  for (let i = 0; i < options.micro; i += 1) {
    await tel.span('filevora.upload.assemble', attrs, body);
  }
  const microSpanNs = ((performance.now() - t0) * 1e6) / options.micro;
  const spanThunks = thunkCalls;
  t0 = performance.now();
  for (let i = 0; i < options.micro; i += 1) {
    if (tel.metering) {
      tel.count('filevora.upload.count', 1, {
        'filevora.upload.mode': 'chunked',
        'filevora.outcome': 'succeeded',
      });
    }
  }
  const microCountNs = ((performance.now() - t0) * 1e6) / options.micro;

  // macro
  const harness = await createTestFiles({});
  const handler = createFilesHandler({
    files: harness.files,
    authenticate: async () => harness.principal,
    authorize: async () => true,
    policy: async () => ({}),
    basePath: BASE,
  });
  const png = samplePng();
  const call = (method: string, pathname: string, init: RequestInit = {}) =>
    handler(new Request(`${ORIGIN}${BASE}${pathname}`, { method, ...init }));
  const jsonBody = (value: unknown) => ({
    body: JSON.stringify(value),
    headers: { 'content-type': 'application/json' },
  });
  async function upload(): Promise<string> {
    const created = await call(
      'POST',
      '/uploads',
      jsonBody({
        filename: 'bench.png',
        mimeType: 'image/png',
        bytes: png.byteLength,
      }),
    );
    if (created.status !== 201) throw new Error(`create ${created.status}`);
    const { id } = (await created.json()) as { id: string };
    const part = await call('PUT', `/uploads/${id}/parts/1`, { body: png });
    if (part.status !== 200) throw new Error(`part ${part.status}`);
    await part.arrayBuffer();
    const done = await call('POST', `/uploads/${id}/complete`, jsonBody({}));
    if (done.status !== 200) throw new Error(`complete ${done.status}`);
    const { file } = (await done.json()) as { file: { id: string } };
    return file.id;
  }

  let fileId = '';
  for (let i = 0; i < 20; i += 1) fileId = await upload();
  const uploadTimes: number[] = [];
  const uploadStart = performance.now();
  for (let i = 0; i < options.iterations; i += 1) {
    const s = performance.now();
    await upload();
    uploadTimes.push(performance.now() - s);
  }
  const uploadSeconds = (performance.now() - uploadStart) / 1000;

  const { url: contentUrl } = (await harness.files.signUrl(
    fileId,
    { baseUrl: `${ORIGIN}${BASE}` },
    { principal: harness.principal },
  )) as { url: string };
  async function deliver(): Promise<void> {
    const response = await handler(new Request(contentUrl));
    if (response.status !== 200) throw new Error(`content ${response.status}`);
    await response.arrayBuffer();
  }
  for (let i = 0; i < 100; i += 1) await deliver();
  const deliveryTimes: number[] = [];
  const deliveryStart = performance.now();
  for (let i = 0; i < options.deliveries; i += 1) {
    const s = performance.now();
    await deliver();
    deliveryTimes.push(performance.now() - s);
  }
  const deliverySeconds = (performance.now() - deliveryStart) / 1000;

  await harness.close();
  await shutdownSdk?.();
  uploadTimes.sort((a, b) => a - b);
  deliveryTimes.sort((a, b) => a - b);
  const result: Result = {
    mode,
    telemetryActive: tel.active,
    metering: tel.metering,
    microBaselineNs,
    microSpanNs,
    microCountNs,
    thunkCalls: spanThunks,
    uploadOps: options.iterations / uploadSeconds,
    uploadP50: quantile(uploadTimes, 0.5),
    uploadP95: quantile(uploadTimes, 0.95),
    deliveryOps: options.deliveries / deliverySeconds,
    deliveryP50: quantile(deliveryTimes, 0.5),
    deliveryP95: quantile(deliveryTimes, 0.95),
  };
  console.log(`BENCH_RESULT ${JSON.stringify(result)}`);
  // The cached BullMQ queue connection of the test harness keeps the loop alive.
  process.exit(0);
}

// --------------------------------------------------------------- parent ----

function machine(): Record<string, string> {
  return {
    cpu: cpus()[0]?.model ?? 'unknown',
    logicalCores: String(cpus().length),
    memoryGiB: (totalmem() / 1024 ** 3).toFixed(0),
    os: `${platform()} ${release()}`,
    node: process.version,
  };
}

/**
 * Keys in the selected Redis database (`DBSIZE` over a raw socket), or
 * `undefined` when Redis does not answer. Upload completion invalidates the
 * usage cache with a `SCAN` over the whole database, so upload latency grows
 * with the key count (see docs/benchmarks/observability.md).
 */
function redisKeyCount(url: string): Promise<number | undefined> {
  return new Promise((resolve) => {
    const { hostname, port, pathname } = new URL(url);
    const db = Number(pathname.replace(/^\//, '') || 0);
    const socket = connect(Number(port || 6379), hostname || '127.0.0.1');
    let reply = '';
    const done = (count: number | undefined) => {
      socket.destroy();
      resolve(count);
    };
    socket.setTimeout(1000, () => done(undefined));
    socket.once('error', () => done(undefined));
    socket.once('connect', () => {
      socket.write(db > 0 ? `SELECT ${db}\r\nDBSIZE\r\n` : 'DBSIZE\r\n');
    });
    socket.on('data', (chunk) => {
      reply += String(chunk);
      const match = /^:(\d+)\r\n/m.exec(reply);
      if (match) done(Number(match[1]));
      else if (reply.startsWith('-')) done(undefined);
    });
  });
}

function spawnChild(mode: Mode): Promise<Result> {
  const preload = pathToFileURL(
    path.join(pkgDir, 'test', 'fixtures', 'block-otel.mjs'),
  ).href;
  const args = [
    ...(mode === 'absent' ? ['--import', preload] : []),
    '--experimental-strip-types',
    '--no-warnings',
    fileURLToPath(import.meta.url),
    '--child',
    mode,
    ...['runs', 'iterations', 'deliveries', 'micro', 'sample'].flatMap(
      (name) => [`--${name}`, String(options[name as keyof typeof options])],
    ),
  ];
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('FILEVORA_OTEL_') || key.startsWith('OTEL_')) {
      delete env[key];
    }
  }
  delete env.NODE_OPTIONS;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15 * 60_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      const line = out.split('\n').find((l) => l.startsWith('BENCH_RESULT '));
      if (code !== 0 || !line) {
        reject(new Error(`${mode} child exited ${code}\n${out}`));
        return;
      }
      resolve(JSON.parse(line.slice('BENCH_RESULT '.length)) as Result);
    });
  });
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? (sorted[mid] ?? Number.NaN)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

async function runParent(): Promise<void> {
  const modeFlag = flag('mode') ?? 'all';
  const modes =
    modeFlag === 'all'
      ? MODES
      : MODES.filter((mode) => mode === (modeFlag as Mode));
  if (modes.length === 0) {
    console.error('--mode takes all, absent, api, or sdk.');
    process.exit(2);
  }
  const redisUrl = process.env.REDIS_URL;
  const redisKeys = redisUrl ? await redisKeyCount(redisUrl) : undefined;
  if (redisKeys === undefined) {
    console.error(
      'Redis is not reachable. Run `pnpm services:up` and set REDIS_URL=redis://127.0.0.1:16379/15.',
    );
    process.exit(2);
  }
  if (redisKeys > 1000) {
    console.error(
      `Warning: the Redis database holds ${redisKeys} keys. Upload latency then measures the usage-cache SCAN, not telemetry; use an empty database (for example REDIS_URL=redis://127.0.0.1:16379/15).`,
    );
  }
  const results = new Map<Mode, Result[]>(modes.map((m) => [m, []]));
  for (let run = 1; run <= options.runs; run += 1) {
    for (const mode of modes) {
      const result = await spawnChild(mode);
      const expected = {
        absent: { telemetryActive: false, metering: false },
        api: { telemetryActive: true, metering: false },
        sdk: { telemetryActive: true, metering: true },
      }[mode];
      if (
        result.telemetryActive !== expected.telemetryActive ||
        result.metering !== expected.metering
      ) {
        throw new Error(`${mode}: unexpected state ${JSON.stringify(result)}`);
      }
      results.get(mode)?.push(result);
      console.error(
        `run ${run}/${options.runs} ${mode}: span ${result.microSpanNs.toFixed(0)} ns, upload ${result.uploadOps.toFixed(1)}/s, delivery ${result.deliveryOps.toFixed(0)}/s`,
      );
    }
  }

  const m = (mode: Mode, key: keyof Result) =>
    median((results.get(mode) ?? []).map((r) => Number(r[key])));
  const base = modes.includes('absent') ? 'absent' : undefined;
  const delta = (mode: Mode, key: keyof Result) => {
    if (!base || mode === base) return '';
    const change = (m(mode, key) / m(base, key) - 1) * 100;
    return ` (${change >= 0 ? '+' : ''}${change.toFixed(1)}%)`;
  };
  const f0 = (n: number) => n.toFixed(0);
  const f1 = (n: number) => n.toFixed(1);
  const f2 = (n: number) => n.toFixed(2);

  console.log('');
  console.log('Machine:', JSON.stringify(machine()));
  console.log(
    `Options: runs=${options.runs} micro=${options.micro} iterations=${options.iterations} deliveries=${options.deliveries} sample=${options.sample} redisKeys=${redisKeys}`,
  );
  console.log('');
  console.log('Micro (median of runs, ns per call)');
  console.log('');
  console.log(
    '| Mode | `await` baseline | `span()` | metric call site | attrs thunk calls |',
  );
  console.log('| --- | ---: | ---: | ---: | ---: |');
  for (const mode of modes) {
    console.log(
      `| ${mode} | ${f0(m(mode, 'microBaselineNs'))} | ${f0(m(mode, 'microSpanNs'))} | ${f0(m(mode, 'microCountNs'))} | ${f0(m(mode, 'thunkCalls'))} |`,
    );
  }
  console.log('');
  console.log('Macro (median of runs)');
  console.log('');
  console.log(
    '| Mode | Uploads/s | Upload p50 (ms) | Upload p95 (ms) | Deliveries/s | Delivery p50 (ms) | Delivery p95 (ms) |',
  );
  console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const mode of modes) {
    console.log(
      `| ${mode} | ${f1(m(mode, 'uploadOps'))}${delta(mode, 'uploadOps')} | ${f2(m(mode, 'uploadP50'))} | ${f2(m(mode, 'uploadP95'))} | ${f0(m(mode, 'deliveryOps'))}${delta(mode, 'deliveryOps')} | ${f2(m(mode, 'deliveryP50'))} | ${f2(m(mode, 'deliveryP95'))} |`,
    );
  }
}

const childIndex = process.argv.indexOf('--child');
if (childIndex !== -1) {
  await runChild(process.argv[childIndex + 1] as Mode);
} else {
  await runParent();
}
