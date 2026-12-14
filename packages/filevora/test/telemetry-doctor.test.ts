import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { metrics, trace } from '@opentelemetry/api';
import type { FilesOptions } from '../dist/config/schema.js';
import { runDoctor, type DoctorReport } from '../dist/diagnostics/doctor.js';
import { startS3Emulator } from '../dist/storage/s3-emulator.js';
import { createTestFiles } from '../dist/testing/index.js';
import { TEST_REDIS_URL } from './local-stack.ts';
import {
  installContextManager,
  memoryMetrics,
  memoryTracing,
} from './telemetry-helpers.ts';

/**
 * Step 06, prompt test 13: `filevora doctor` reports the API presence, the
 * registered providers, the privacy flags, and the worker setup warning.
 * The OTel checks are never required, so `ok` never changes because of them.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(here, '..');
const BIN = path.join(PACKAGE_DIR, 'bin', 'filevora.js');
const BLOCK = pathToFileURL(path.join(here, 'fixtures', 'block-otel.mjs')).href;
const SETUP_FIXTURE = path.join(here, 'fixtures', 'otel-file-setup.mjs');
const OTEL_IDS = [
  'otel-api',
  'otel-providers',
  'otel-privacy',
  'otel-worker-setup',
];

type Check = DoctorReport['checks'][number];

let root = '';
let emulator: Awaited<ReturnType<typeof startS3Emulator>>;
let restoreContext: () => void;

before(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'filevora-otel-doctor-'));
  emulator = await startS3Emulator({
    bucket: 'filevora-test',
    secret: 'test-secret-value',
  });
  restoreContext = installContextManager();
});

after(async () => {
  restoreContext();
  await emulator.close();
  rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  trace.disable();
  metrics.disable();
});

/** Process env without telemetry variables or a `NODE_OPTIONS` preload. */
function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('FILEVORA_')) delete env[key];
  }
  delete env.NODE_OPTIONS;
  return { ...env, ...extra };
}

function baseOptions(): FilesOptions {
  const dir = mkdtempSync(path.join(root, 'doctor-'));
  return {
    env: 'test',
    database: { url: `sqlite://${path.join(dir, 'meta.sqlite')}` },
    storage: {
      s3: {
        endpoint: emulator.url,
        region: 'us-east-1',
        bucket: 'filevora-test',
        accessKeyId: 'test',
        secretAccessKey: 'test-secret-value',
        forcePathStyle: true,
      },
    },
    queue: { redisUrl: TEST_REDIS_URL },
  };
}

async function doctor(
  overrides: FilesOptions = {},
  env: NodeJS.ProcessEnv = cleanEnv(),
): Promise<DoctorReport> {
  return runDoctor({ ...baseOptions(), ...overrides }, env);
}

function check(report: DoctorReport, id: string): Check {
  const found = report.checks.find((item) => item.id === id);
  assert.ok(found, `check ${id} present`);
  return found;
}

function providers() {
  const tracing = memoryTracing();
  const meters = memoryMetrics();
  return {
    telemetry: {
      tracerProvider: tracing.provider,
      meterProvider: meters.provider,
    },
    tracing,
    meters,
    async shutdown() {
      await tracing.shutdown();
      await meters.shutdown();
    },
  };
}

/** Nothing in a check names a path, a URL, or the temp directory. */
function assertNoPaths(item: Check, ...secrets: string[]) {
  const text = `${item.message}\n${item.explanation}\n${item.fix}`;
  assert.doesNotMatch(text, /(?:^|[\s(])\/(?:Users|home|tmp|private|var)\//);
  assert.doesNotMatch(text, /file:\/\//);
  for (const secret of secrets) assert.ok(!text.includes(secret), secret);
}

describe('otel-api and otel-providers', () => {
  test('API present, no providers: version reported, providers warn, ok unchanged', async () => {
    const report = await doctor();
    const api = check(report, 'otel-api');
    assert.equal(api.status, 'pass');
    assert.equal(api.code, 'OK');
    assert.match(api.message, /^@opentelemetry\/api \d+\.\d+\.\d+ installed$/);
    assert.equal(api.required, false);
    const providersCheck = check(report, 'otel-providers');
    assert.equal(providersCheck.status, 'warn');
    assert.equal(providersCheck.code, 'DOCTOR_OTEL_PROVIDERS');
    assert.equal(providersCheck.message, 'tracer: none; meter: none');
    assert.match(providersCheck.explanation, /checks the process it runs in/);
    // Appended after the other checks (only the 1.6.0 mcp-* checks follow),
    // in this order; never required.
    const ids = report.checks.map((item) => item.id);
    const first = ids.indexOf(OTEL_IDS[0]!);
    assert.deepEqual(ids.slice(first, first + OTEL_IDS.length), OTEL_IDS);
    assert.ok(
      ids.slice(first + OTEL_IDS.length).every((id) => id.startsWith('mcp-')),
    );
    for (const id of OTEL_IDS) assert.equal(check(report, id).required, false);
    const disabled = await doctor({ telemetry: { enabled: false } });
    assert.equal(report.ok, disabled.ok);
    const required = (r: DoctorReport) =>
      r.checks.filter((item) => item.required).map((item) => item.status);
    assert.deepEqual(required(report), required(disabled));
    const off = check(disabled, 'otel-providers');
    assert.equal(off.status, 'pass');
    assert.match(off.message, /telemetry\.enabled is false/);
  });

  test('a global SDK or explicit providers pass; one missing provider warns', async () => {
    const global = providers();
    trace.setGlobalTracerProvider(global.tracing.provider);
    metrics.setGlobalMeterProvider(global.meters.provider);
    try {
      const report = await doctor();
      const item = check(report, 'otel-providers');
      assert.equal(item.status, 'pass');
      assert.equal(item.code, 'OK');
      assert.equal(item.message, 'tracer: registered; meter: registered');
    } finally {
      trace.disable();
      metrics.disable();
      await global.shutdown();
    }
    const explicit = providers();
    try {
      const both = check(
        await doctor({ telemetry: explicit.telemetry }),
        'otel-providers',
      );
      assert.equal(both.status, 'pass');
      const tracerOnly = check(
        await doctor({
          telemetry: { tracerProvider: explicit.tracing.provider },
        }),
        'otel-providers',
      );
      assert.equal(tracerOnly.status, 'warn');
      assert.equal(tracerOnly.message, 'tracer: registered; meter: none');
    } finally {
      await explicit.shutdown();
    }
  });

  test('files.doctor() sees the instance providers (they are not in the worker options)', async () => {
    const explicit = providers();
    const harness = await createTestFiles({
      queue: { redisUrl: TEST_REDIS_URL },
      telemetry: explicit.telemetry,
    });
    try {
      const report = await harness.files.doctor();
      assert.equal(check(report, 'otel-providers').status, 'pass');
      const worker = check(report, 'otel-worker-setup');
      assert.equal(worker.status, 'pass');
      assert.equal(worker.message, 'worker runs in-process');
    } finally {
      await harness.close();
      await explicit.shutdown();
    }
  });
});

describe('otel-privacy', () => {
  test('the message reflects the effective flags', async () => {
    const defaults = check(await doctor(), 'otel-privacy');
    assert.equal(defaults.status, 'pass');
    assert.equal(
      defaults.message,
      'recordIds=true, recordTenant=false, metricTenantAttribute=false, segmentSpans=false, propagateWebhooks=false',
    );
    const flipped = check(
      await doctor({
        telemetry: {
          recordIds: false,
          recordTenant: true,
          metricTenantAttribute: true,
          segmentSpans: true,
          propagateWebhooks: true,
        },
      }),
      'otel-privacy',
    );
    assert.equal(
      flipped.message,
      'recordIds=false, recordTenant=true, metricTenantAttribute=true, segmentSpans=true, propagateWebhooks=true',
    );
  });

  test('FILEVORA_OTEL_* variables are known to the env check and applied', async () => {
    const report = await doctor(
      {},
      cleanEnv({
        FILEVORA_OTEL_RECORD_IDS: 'false',
        FILEVORA_OTEL_RECORD_TENANT: 'true',
        FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE: 'false',
        FILEVORA_OTEL_SEGMENT_SPANS: 'false',
        FILEVORA_OTEL_PROPAGATE_WEBHOOKS: 'true',
        FILEVORA_OTEL_ENABLED: 'true',
      }),
    );
    const env = check(report, 'env');
    assert.equal(env.status, 'pass');
    assert.notEqual(env.code, 'DOCTOR_UNKNOWN_ENV');
    assert.equal(
      check(report, 'otel-privacy').message,
      'recordIds=false, recordTenant=true, metricTenantAttribute=false, segmentSpans=false, propagateWebhooks=true',
    );
  });
});

describe('otel-worker-setup', () => {
  test('worker mode with active telemetry and no setup warns; a setup or a preload passes', async () => {
    const explicit = providers();
    const worker = (
      telemetry: FilesOptions['telemetry'],
      env?: NodeJS.ProcessEnv,
    ) =>
      doctor(
        {
          processing: { mode: 'worker', spawn: 'never' },
          telemetry: { ...explicit.telemetry, ...telemetry },
        },
        env,
      ).then((report) => check(report, 'otel-worker-setup'));
    try {
      // Autospawn off: jobs run in separate `filevora worker` processes.
      const missing = await worker({});
      assert.equal(missing.status, 'warn');
      assert.equal(missing.code, 'DOCTOR_OTEL_WORKER_SETUP');
      assert.match(missing.message, /no worker setup module is configured/);
      assert.match(missing.explanation, /cannot see the flags/);
      assert.match(missing.fix, /FILEVORA_TELEMETRY_SETUP/);
      assert.match(missing.fix, /--telemetry-setup/);
      // Autospawn on: the embedded child.
      const embedded = check(
        await doctor({
          processing: { mode: 'worker', spawn: 'on-demand' },
          telemetry: explicit.telemetry,
        }),
        'otel-worker-setup',
      );
      assert.equal(embedded.code, 'DOCTOR_OTEL_WORKER_SETUP');
      assert.match(embedded.message, /embedded worker has no setup module/);
      assert.match(embedded.explanation, /child process/);

      const configured = await worker({ setupModule: SETUP_FIXTURE });
      assert.equal(configured.status, 'pass');
      assert.equal(
        configured.message,
        'worker setup module: otel-file-setup.mjs',
      );
      assertNoPaths(configured, here);

      const fromUrl = await worker({
        setupModule: pathToFileURL(SETUP_FIXTURE).href,
      });
      assert.equal(fromUrl.message, 'worker setup module: otel-file-setup.mjs');

      const secretDir = path.join(root, 'secret-dir-q4');
      mkdirSync(secretDir);
      for (const setupModule of [
        path.join(secretDir, 'missing-otel-setup.mjs'),
        './secret-dir-q4/missing-otel-setup.mjs',
        'otel-setup-package',
      ]) {
        const broken = await worker({ setupModule });
        assert.equal(broken.status, 'warn', setupModule);
        assert.equal(broken.code, 'DOCTOR_OTEL_SETUP_MODULE');
        assertNoPaths(broken, 'secret-dir-q4', root);
      }
      const notFound = await worker({
        setupModule: path.join(secretDir, 'missing-otel-setup.mjs'),
      });
      assert.match(notFound.message, /missing-otel-setup\.mjs/);

      const preload = await worker(
        {},
        cleanEnv({ NODE_OPTIONS: '--import ./otel-setup.mjs' }),
      );
      assert.equal(preload.status, 'pass');
      assert.equal(preload.message, 'NODE_OPTIONS preload detected');
      const required = await worker(
        {},
        cleanEnv({ NODE_OPTIONS: '--max-old-space-size=512 -r ./otel.cjs' }),
      );
      assert.equal(required.message, 'NODE_OPTIONS preload detected');
      const heapOnly = await worker(
        {},
        cleanEnv({ NODE_OPTIONS: '--max-old-space-size=512' }),
      );
      assert.equal(heapOnly.code, 'DOCTOR_OTEL_WORKER_SETUP');

      const twice = await worker(
        { setupModule: SETUP_FIXTURE },
        cleanEnv({ NODE_OPTIONS: '--import=./otel-setup.mjs' }),
      );
      assert.equal(twice.status, 'warn');
      assert.equal(twice.code, 'DOCTOR_OTEL_DOUBLE_SETUP');
      assertNoPaths(twice, here);

      const fromEnv = await doctor(
        {
          processing: { mode: 'worker', spawn: 'never' },
          telemetry: explicit.telemetry,
        },
        cleanEnv({ FILEVORA_TELEMETRY_SETUP: SETUP_FIXTURE }),
      );
      assert.equal(check(fromEnv, 'otel-worker-setup').status, 'pass');
      assert.equal(check(fromEnv, 'env').status, 'pass');
    } finally {
      await explicit.shutdown();
    }
  });

  test(
    'distributed mode (PostgreSQL) warns too',
    {
      skip: !process.env.FILEVORA_POSTGRES_URL && 'needs FILEVORA_POSTGRES_URL',
    },
    async () => {
      const explicit = providers();
      try {
        const distributed = check(
          await doctor({
            database: { url: process.env.FILEVORA_POSTGRES_URL! },
            processing: { mode: 'distributed' },
            telemetry: explicit.telemetry,
          }),
          'otel-worker-setup',
        );
        assert.equal(distributed.status, 'warn');
        assert.equal(distributed.code, 'DOCTOR_OTEL_WORKER_SETUP');
        assert.match(distributed.explanation, /cannot see the flags/);
      } finally {
        await explicit.shutdown();
      }
    },
  );

  test('inactive telemetry and disabled telemetry pass', async () => {
    // The CLI case: no SDK in this process, so nothing to continue.
    const inactive = check(
      await doctor({ processing: { mode: 'worker', spawn: 'never' } }),
      'otel-worker-setup',
    );
    assert.equal(inactive.status, 'pass');
    assert.match(inactive.message, /not active in this process/);
    const disabled = check(
      await doctor({
        processing: { mode: 'worker', spawn: 'never' },
        telemetry: { enabled: false, setupModule: './nowhere/otel.mjs' },
      }),
      'otel-worker-setup',
    );
    assert.equal(disabled.status, 'pass');
    assert.equal(disabled.message, 'telemetry is disabled');
  });
});

/** `node [--import block-otel] bin/filevora.js doctor --json` against the test stack. */
async function cliDoctor(
  blockApi: boolean,
  extra: NodeJS.ProcessEnv,
): Promise<{ code: number | null; report: DoctorReport; stderr: string }> {
  const dir = mkdtempSync(path.join(root, 'cli-'));
  const env = cleanEnv({
    FILEVORA_ENV: 'test',
    FILEVORA_DATABASE_URL: `sqlite://${path.join(dir, 'meta.sqlite')}`,
    FILEVORA_S3_ENDPOINT: emulator.url,
    FILEVORA_S3_REGION: 'us-east-1',
    FILEVORA_S3_BUCKET: 'filevora-test',
    FILEVORA_S3_ACCESS_KEY_ID: 'test',
    FILEVORA_S3_SECRET_ACCESS_KEY: 'test-secret-value',
    FILEVORA_S3_FORCE_PATH_STYLE: 'true',
    REDIS_URL: TEST_REDIS_URL,
    ...extra,
  });
  const child = spawn(
    process.execPath,
    [...(blockApi ? ['--import', BLOCK] : []), BIN, 'doctor', '--json'],
    { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    child.on('exit', (exit) => {
      clearTimeout(timer);
      resolve(exit);
    });
  });
  return { code, report: JSON.parse(stdout) as DoctorReport, stderr };
}

test(
  'API absent: the CLI doctor reports it and exits as with telemetry off',
  {
    timeout: 200_000,
  },
  async () => {
    const absent = await cliDoctor(true, {
      FILEVORA_TELEMETRY_SETUP: SETUP_FIXTURE,
    });
    const off = await cliDoctor(false, { FILEVORA_OTEL_ENABLED: 'false' });
    assert.equal(absent.code, off.code, absent.stderr);
    assert.equal(absent.report.ok, off.report.ok);
    const api = check(absent.report, 'otel-api');
    // A setup module is configured, so a missing API is worth a warning.
    assert.equal(api.status, 'warn');
    assert.equal(api.code, 'DOCTOR_OTEL_API');
    assert.equal(api.message, '@opentelemetry/api not installed');
    assert.equal(
      check(absent.report, 'otel-providers').message,
      'tracer: none; meter: none (@opentelemetry/api not installed)',
    );
    const plain = await cliDoctor(true, {});
    assert.equal(plain.code, off.code);
    const quiet = check(plain.report, 'otel-api');
    assert.equal(quiet.status, 'pass');
    assert.equal(
      quiet.message,
      '@opentelemetry/api not installed; telemetry is a no-op',
    );
    assert.doesNotMatch(plain.stderr, /opentelemetry/i);
    // The CLI process registers no SDK: with the API present the doctor says so.
    const present = await cliDoctor(false, {});
    assert.equal(present.code, off.code);
    assert.equal(check(present.report, 'otel-api').status, 'pass');
    assert.equal(
      check(present.report, 'otel-providers').code,
      'DOCTOR_OTEL_PROVIDERS',
    );
  },
);
