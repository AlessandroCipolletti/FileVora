import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { propagation, SpanKind, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import type { FilesOptions } from '../dist/config/schema.js';
import type { Files } from '../dist/server/index.js';
import {
  preloadTelemetrySetup,
  resolveSetupModule,
} from '../dist/telemetry/setup-loader.js';
import { samplePng } from '../dist/testing/index.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack } from './local-stack.ts';
import { installContextManager, memoryTracing } from './telemetry-helpers.ts';

/**
 * Step 03b (ADR 0037 D9): traces continue into worker processes that do not
 * share memory with the host. The setup fixture writes every span of the
 * worker process to a JSON-lines file; the parent's spans stay in memory.
 * Needs Redis and `pnpm build` (spawns `dist/worker/child.js` and the bin).
 */

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const BIN = path.join(packageRoot, 'bin/filevora.js');
const SETUP = 'test/fixtures/otel-file-setup.mjs';
const principal = { id: 'user-otel-worker', tenantId: 'tenant-otel-worker' };
const ctx = { principal };
const hasRedis = Boolean(process.env.REDIS_URL);
const tracing = memoryTracing();
let restoreContext: () => void;

interface SpanLine {
  name: string;
  kind: number;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  links: Array<{
    traceId: string;
    spanId: string;
    attributes: Record<string, unknown>;
  }>;
  attributes: Record<string, unknown>;
}

before(() => {
  restoreContext = installContextManager();
  trace.setGlobalTracerProvider(tracing.provider);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
});

after(async () => {
  await tracing.shutdown();
  restoreContext();
});

beforeEach(() => tracing.reset());

async function workerStack(dir: string, overrides: FilesOptions = {}) {
  return startLocalStack(dir, {
    queue: { leaseSeconds: 2, maxAttempts: 3 },
    defaults: { allowedMimeTypes: ['image/png'] },
    ...overrides,
  });
}

/** Upload a PNG; the upload queues `preset_<fileId>`. Returns the job id. */
async function uploadPng(files: Files): Promise<string> {
  const png = samplePng();
  const session = await files.createUpload(
    { filename: 'dot.png', mimeType: 'image/png', bytes: png.byteLength },
    ctx,
  );
  await files.writePart(session.id, 1, png, ctx);
  const file = await files.completeUpload(session.id, {}, ctx);
  return `preset_${file.id}`;
}

function enqueueSpan(jobId: string): ReadableSpan {
  const found = tracing
    .spans()
    .filter(
      (span) =>
        span.name === 'filevora.job.enqueue' &&
        span.attributes['filevora.job.id'] === jobId,
    );
  assert.equal(found.length, 1, `one enqueue span for ${jobId}`);
  return found[0] as ReadableSpan;
}

async function waitFor(
  check: () => Promise<boolean> | boolean,
  timeoutMs: number,
  what: string,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function jobSucceeded(files: Files, jobId: string): Promise<void> {
  await waitFor(
    async () => (await files.getJob(jobId, ctx)).state === 'succeeded',
    30_000,
    `${jobId} to succeed`,
  );
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readLines(file: string): SpanLine[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SpanLine);
}

function processLines(file: string, jobId: string): SpanLine[] {
  return readLines(file).filter(
    (line) =>
      line.name === 'filevora.job.process' &&
      line.attributes['filevora.job.id'] === jobId,
  );
}

/**
 * Pid of the embedded child from its lease (`<db dir>/.filevora`). Calling
 * `ensureWorker()` instead could spawn a second child once the 2 s test
 * lease runs out on a loaded machine.
 */
function childPid(dir: string): number {
  const lease = JSON.parse(
    readFileSync(path.join(dir, '.filevora', 'worker-lease.json'), 'utf8'),
  ) as { pid: number };
  assert.ok(lease.pid > 0 && lease.pid !== process.pid);
  return lease.pid;
}

/** The worker's `filevora.job.process` line for the job, linked to the parent's enqueue span. */
function assertLinkedProcessLine(
  file: string,
  jobId: string,
  enqueue: ReadableSpan,
): void {
  const lines = processLines(file, jobId);
  assert.equal(lines.length, 1, `one job.process line for ${jobId}`);
  const processLine = lines[0] as SpanLine;
  assert.equal(processLine.kind, SpanKind.CONSUMER);
  assert.equal(processLine.parentSpanId, undefined);
  assert.notEqual(processLine.traceId, enqueue.spanContext().traceId);
  assert.ok(
    processLine.links.some(
      (link) =>
        link.spanId === enqueue.spanContext().spanId &&
        link.traceId === enqueue.spanContext().traceId,
    ),
    'job.process links to the enqueue span',
  );
}

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runBin(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 30_000,
  onSpawn?: (child: ChildProcess) => void,
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: packageRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    onSpawn?.(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`filevora ${args[0]} did not exit: ${stderr}`));
    }, timeoutMs);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** Env for a CLI run: no setup unless the case sets one. */
function cliEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (!('FILEVORA_TELEMETRY_SETUP' in extra)) {
    delete env.FILEVORA_TELEMETRY_SETUP;
  }
  delete env.FILEVORA_CONFIG_PATH;
  return env;
}

test('resolveSetupModule accepts paths and file URLs, never bare specifiers', () => {
  const absolute = path.join(packageRoot, SETUP);
  const url = pathToFileURL(absolute).href;
  assert.equal(resolveSetupModule(SETUP, packageRoot), url);
  assert.equal(resolveSetupModule(`./${SETUP}`, packageRoot), url);
  assert.equal(resolveSetupModule(absolute), url);
  assert.equal(resolveSetupModule(url), url);
  assert.throws(
    () => resolveSetupModule('some-package'),
    /must be a path or file URL/,
  );
  assert.throws(
    () => resolveSetupModule('./nope/missing.mjs', packageRoot),
    (error: Error) =>
      error.message === 'Telemetry setup module not found: missing.mjs',
  );
});

test(
  'autospawned child: the setup module loads through --import and the job span links to the enqueue span',
  { skip: !hasRedis && 'needs REDIS_URL', timeout: 60_000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-child-'));
    const output = path.join(dir, 'spans.jsonl');
    process.env.FILEVORA_TEST_OTEL_FILE = output;
    // Batch mode: the child writes lines only when it flushes before exit.
    process.env.FILEVORA_TEST_OTEL_BATCH = '1';
    const stack = await workerStack(dir, {
      processing: { mode: 'worker', spawn: 'on-demand' },
      telemetry: { setupModule: SETUP },
    });
    const files = stack.files;
    let pid = 0;
    try {
      const jobId = await uploadPng(files);
      pid = childPid(dir);
      const enqueue = enqueueSpan(jobId);
      await jobSucceeded(files, jobId);
      assert.equal(
        processLines(output, jobId).length,
        0,
        'nothing exported before the flush',
      );
      // close() sends SIGTERM; the child lets the active job (and its span)
      // finish, flushes the setup's providers, then exits.
      await files.close();
      await waitFor(() => !alive(pid), 15_000, 'the child to exit');
      assertLinkedProcessLine(output, jobId, enqueue);
    } finally {
      delete process.env.FILEVORA_TEST_OTEL_FILE;
      delete process.env.FILEVORA_TEST_OTEL_BATCH;
      if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'standalone filevora worker: --telemetry-setup and FILEVORA_TELEMETRY_SETUP load the setup and flush before exit',
  { skip: !hasRedis && 'needs REDIS_URL', timeout: 90_000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-cli-'));
    const stack = await workerStack(dir, {
      processing: { mode: 'worker', spawn: 'never' },
    });
    const files = stack.files;
    const configPath = path.join(dir, 'worker-config.json');
    writeFileSync(
      configPath,
      JSON.stringify(workerConfigOptions(files.config)),
      {
        mode: 0o600,
      },
    );
    try {
      // The flag.
      const flagOutput = path.join(dir, 'flag.jsonl');
      const flagJob = await uploadPng(files);
      const flagEnqueue = enqueueSpan(flagJob);
      const flagRun = await runBin(
        [
          'worker',
          '--max-idle-ms=1500',
          `--config=${configPath}`,
          `--telemetry-setup=${SETUP}`,
        ],
        // Batch mode: the line exists only if the CLI flushed before exit.
        cliEnv({
          FILEVORA_TEST_OTEL_FILE: flagOutput,
          FILEVORA_TEST_OTEL_BATCH: '1',
        }),
      );
      assert.equal(flagRun.code, 0, flagRun.stderr);
      assert.equal((await files.getJob(flagJob, ctx)).state, 'succeeded');
      assertLinkedProcessLine(flagOutput, flagJob, flagEnqueue);

      // The env variable, no flag.
      tracing.reset();
      const envOutput = path.join(dir, 'env.jsonl');
      const envJob = await uploadPng(files);
      const envEnqueue = enqueueSpan(envJob);
      const envRun = await runBin(
        ['worker', '--max-idle-ms=1500', `--config=${configPath}`],
        cliEnv({
          FILEVORA_TEST_OTEL_FILE: envOutput,
          FILEVORA_TELEMETRY_SETUP: SETUP,
        }),
      );
      assert.equal(envRun.code, 0, envRun.stderr);
      assertLinkedProcessLine(envOutput, envJob, envEnqueue);
    } finally {
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'standalone filevora worker without bounds: SIGTERM finishes the job, flushes telemetry, and exits 0',
  { skip: !hasRedis && 'needs REDIS_URL', timeout: 90_000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-sigterm-'));
    const stack = await workerStack(dir, {
      processing: { mode: 'worker', spawn: 'never' },
    });
    const files = stack.files;
    const configPath = path.join(dir, 'worker-config.json');
    writeFileSync(
      configPath,
      JSON.stringify(workerConfigOptions(files.config)),
      { mode: 0o600 },
    );
    const output = path.join(dir, 'spans.jsonl');
    let worker: ChildProcess | undefined;
    try {
      const jobId = await uploadPng(files);
      const enqueue = enqueueSpan(jobId);
      const run = runBin(
        ['worker', `--config=${configPath}`, `--telemetry-setup=${SETUP}`],
        cliEnv({
          FILEVORA_TEST_OTEL_FILE: output,
          FILEVORA_TEST_OTEL_BATCH: '1',
        }),
        60_000,
        (child) => (worker = child),
      );
      await jobSucceeded(files, jobId);
      assert.equal(processLines(output, jobId).length, 0);
      worker?.kill('SIGTERM');
      const result = await run;
      assert.equal(result.code, 0, result.stderr);
      assertLinkedProcessLine(output, jobId, enqueue);
    } finally {
      if (worker && worker.exitCode === null && worker.signalCode === null) {
        worker.kill('SIGKILL');
      }
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('preloadTelemetrySetup: flag forms, the env fallback, and the cases that load nothing', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-preload-'));
  const loads = () =>
    (globalThis as { __filevoraSetupLoads?: Record<string, number> })
      .__filevoraSetupLoads ?? {};
  /** A setup module that counts its own evaluation under `name`. */
  const counting = (name: string) => {
    const file = path.join(dir, `${name}.mjs`);
    writeFileSync(
      file,
      `const all = (globalThis.__filevoraSetupLoads ??= {});\nall[${JSON.stringify(name)}] = (all[${JSON.stringify(name)}] ?? 0) + 1;\n`,
    );
    return file;
  };
  const throwing = path.join(dir, 'throws.mjs');
  writeFileSync(throwing, "throw new Error('must not load');\n");
  try {
    const envOnly = { FILEVORA_TELEMETRY_SETUP: throwing };
    // Other commands and --help never read the flag or the variable.
    await preloadTelemetrySetup(['doctor'], envOnly);
    await preloadTelemetrySetup(
      ['migrate', `--telemetry-setup=${throwing}`],
      {},
    );
    await preloadTelemetrySetup(['worker', '--help'], envOnly);
    await preloadTelemetrySetup(
      ['worker', '--help', `--telemetry-setup=${throwing}`],
      {},
    );
    // Unset or blank variable, no flag: nothing to load.
    await preloadTelemetrySetup(['worker', '--once'], {});
    await preloadTelemetrySetup(['worker'], { FILEVORA_TELEMETRY_SETUP: '  ' });

    // A flag without a value is an error, never "no setup".
    for (const argv of [
      ['worker', '--telemetry-setup='],
      ['worker', '--telemetry-setup=   '],
      ['worker', '--telemetry-setup'],
      ['worker', '--telemetry-setup', '--once'],
    ]) {
      await assert.rejects(
        preloadTelemetrySetup(argv, envOnly),
        /--telemetry-setup needs a module path/,
        argv.join(' '),
      );
    }

    // `--telemetry-setup <path>` (space form) wins over the variable.
    const spaced = counting('spaced');
    await preloadTelemetrySetup(
      ['worker', '--once', '--telemetry-setup', spaced],
      envOnly,
    );
    assert.equal(loads().spaced, 1);
    // `--telemetry-setup=<file: URL>` wins over the variable too.
    const inline = counting('inline');
    await preloadTelemetrySetup(
      ['worker', `--telemetry-setup=${pathToFileURL(inline).href}`],
      envOnly,
    );
    assert.equal(loads().inline, 1);
    // The variable alone, padded with spaces.
    const fromEnv = counting('from-env');
    await preloadTelemetrySetup(['worker'], {
      FILEVORA_TELEMETRY_SETUP: `  ${fromEnv} `,
    });
    assert.equal(loads()['from-env'], 1);

    // A file: URL with a host is not a local path (POSIX).
    if (process.platform !== 'win32') {
      assert.throws(
        () => resolveSetupModule('file://fileserver/share/otel.mjs'),
        /must be a path or file URL/,
      );
    }
  } finally {
    delete (globalThis as { __filevoraSetupLoads?: unknown })
      .__filevoraSetupLoads;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failing setup module is reported by file name only: POSIX, Windows drive, UNC, and file: URL paths, no credentials', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-reason-'));
  const message = [
    "Cannot find package 'x' imported from C:\\Users\\alice\\app\\otel.mjs",
    '(also \\\\fs01\\share\\alice\\otel.mjs,',
    'file:///C:/Users/alice/app/otel.mjs,',
    'file://fs01/share/alice/otel.mjs,',
    'D:/alice/otel.mjs and /home/alice/app/otel.mjs)',
    'connecting to redis://default:s3cr3t-pass@cache.internal:6379',
  ].join(' ');
  const failing = path.join(dir, 'paths.mjs');
  writeFileSync(failing, `throw new Error(${JSON.stringify(message)});\n`);
  try {
    await assert.rejects(
      preloadTelemetrySetup(['worker', `--telemetry-setup=${failing}`], {}),
      (error: Error) => {
        assert.match(
          error.message,
          /^Telemetry setup module failed to load \(paths\.mjs\): Cannot find package 'x' imported from otel\.mjs/,
        );
        assert.equal(error.message.includes('alice'), false, error.message);
        assert.equal(error.message.includes('fs01'), false, error.message);
        assert.equal(error.message.includes('s3cr3t-pass'), false);
        assert.equal(error.message.includes(dir), false);
        // Each of the six paths is cut to its last segment.
        assert.equal(error.message.match(/otel\.mjs/g)?.length, 6);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * An HTTP proxy in front of the S3 emulator that holds every GET whose path
 * contains `holdPath` until `release()`. Requests keep their signed Host
 * header, so SigV4 still verifies at the emulator.
 */
async function holdingProxy(target: string, holdPath: string) {
  const upstream = new URL(target);
  const held: ServerResponse[] = [];
  let onHeld: () => void = () => {};
  const firstHeld = new Promise<void>((resolve) => (onHeld = resolve));
  const forward = (req: IncomingMessage, res: ServerResponse) => {
    const out = httpRequest(
      {
        hostname: upstream.hostname,
        port: upstream.port,
        method: req.method,
        path: req.url,
        headers: req.headers,
      },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      },
    );
    out.on('error', () => res.destroy());
    req.pipe(out);
  };
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url?.includes(holdPath)) {
      held.push(res);
      onHeld();
      return;
    }
    forward(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    firstHeld,
    close: async () => {
      for (const res of held) res.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test(
  'standalone filevora worker: the first SIGTERM waits for the active job, a second signal exits at once with 143',
  { skip: !hasRedis && 'needs REDIS_URL', timeout: 90_000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-double-'));
    const stack = await workerStack(dir, {
      processing: { mode: 'worker', spawn: 'never' },
    });
    const files = stack.files;
    let worker: ChildProcess | undefined;
    let proxy: Awaited<ReturnType<typeof holdingProxy>> | undefined;
    try {
      const jobId = await uploadPng(files);
      const fileId = jobId.slice('preset_'.length);
      // The worker reads the original through a proxy that never answers, so
      // its job stays active until the process ends.
      proxy = await holdingProxy(stack.emulatorUrl, fileId);
      const options = workerConfigOptions(files.config);
      assert.ok(
        options.storage?.s3?.endpoint,
        'worker options carry the S3 endpoint',
      );
      options.storage.s3.endpoint = proxy.url;
      const configPath = path.join(dir, 'worker-config.json');
      writeFileSync(configPath, JSON.stringify(options), { mode: 0o600 });
      const run = runBin(
        ['worker', `--config=${configPath}`],
        cliEnv(),
        60_000,
        (child) => (worker = child),
      );
      await Promise.race([
        proxy.firstHeld,
        run.then((result) => {
          throw new Error(
            `worker exited early: ${result.code} ${result.stderr}`,
          );
        }),
      ]);
      worker?.kill('SIGTERM');
      // Graceful: the held job keeps the worker running.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.equal(worker?.exitCode, null, 'still waiting for the active job');
      assert.equal(worker?.signalCode, null);
      const signalled = Date.now();
      worker?.kill('SIGTERM');
      const result = await run;
      assert.equal(result.code, 143, result.stderr);
      assert.ok(
        Date.now() - signalled < 5000,
        'the second signal exits at once',
      );
    } finally {
      if (worker && worker.exitCode === null && worker.signalCode === null) {
        worker.kill('SIGKILL');
      }
      await proxy?.close();
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('filevora worker rejects a bare specifier, a missing module, and a throwing module', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-bad-setup-'));
  try {
    const bare = await runBin(
      ['worker', '--once', '--telemetry-setup=some-package'],
      cliEnv(),
    );
    assert.equal(bare.code, 1);
    assert.match(bare.stderr, /must be a path or file URL/);

    const missing = await runBin(
      [
        'worker',
        '--once',
        `--telemetry-setup=${path.join(dir, 'missing.mjs')}`,
      ],
      cliEnv(),
    );
    assert.equal(missing.code, 1);
    assert.match(
      missing.stderr,
      /Telemetry setup module not found: missing\.mjs/,
    );
    assert.equal(missing.stderr.includes(dir), false);

    const relative = await runBin(
      ['worker', '--once', '--telemetry-setup=./missing.mjs'],
      cliEnv(),
    );
    assert.equal(relative.code, 1);
    assert.equal(relative.stderr.includes(packageRoot), false);

    // The env variable takes the same path; the flag wins over it.
    const fromEnv = await runBin(
      ['worker', '--once'],
      cliEnv({ FILEVORA_TELEMETRY_SETUP: 'some-package' }),
    );
    assert.equal(fromEnv.code, 1);
    assert.match(fromEnv.stderr, /must be a path or file URL/);

    const throwing = path.join(dir, 'throws.mjs');
    writeFileSync(throwing, "throw new Error('setup exploded');\n");
    const thrown = await runBin(
      ['worker', '--once', `--telemetry-setup=${throwing}`],
      cliEnv(),
    );
    assert.equal(thrown.code, 1);
    assert.match(
      thrown.stderr,
      /Telemetry setup module failed to load \(throws\.mjs\): setup exploded/,
    );
    assert.equal(thrown.stderr.includes(dir), false);

    // Node's own message names the importing file by full path; only its
    // basename reaches stderr.
    const importsMissing = path.join(dir, 'imports-missing.mjs');
    writeFileSync(
      importsMissing,
      "import 'filevora-test-no-such-otel-package';\n",
    );
    const unresolved = await runBin(
      ['worker', '--once', `--telemetry-setup=${importsMissing}`],
      cliEnv(),
    );
    assert.equal(unresolved.code, 1);
    assert.match(
      unresolved.stderr,
      /failed to load \(imports-missing\.mjs\): .*filevora-test-no-such-otel-package.*imports-missing\.mjs/,
    );
    assert.equal(unresolved.stderr.includes(dir), false);
    assert.equal(unresolved.stderr.includes(realpathSync(dir)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('filevora worker --help lists --telemetry-setup and imports nothing', async () => {
  const help = await runBin(
    ['worker', '--help', '--telemetry-setup=some-package'],
    cliEnv(),
  );
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /--telemetry-setup/);
  assert.match(help.stdout, /experimental/);
  // Other commands never read the flag or the env variable.
  const version = await runBin(
    ['--version'],
    cliEnv({ FILEVORA_TELEMETRY_SETUP: 'some-package' }),
  );
  assert.equal(version.code, 0, version.stderr);
});

test(
  'autospawned child with a missing setup module still processes the job and warns once',
  { skip: !hasRedis && 'needs REDIS_URL', timeout: 60_000 },
  async () => {
    const dir = mkdtempSync(
      path.join(tmpdir(), 'filevora-otel-child-missing-'),
    );
    const warnings: Array<Error & { code?: string }> = [];
    const onWarning = (warning: Error & { code?: string }) =>
      warnings.push(warning);
    process.on('warning', onWarning);
    const stack = await workerStack(dir, {
      processing: { mode: 'worker', spawn: 'on-demand' },
      telemetry: { setupModule: path.join(dir, 'missing-setup.mjs') },
    });
    const files = stack.files;
    let pid = 0;
    try {
      const jobId = await uploadPng(files);
      pid = childPid(dir);
      await jobSucceeded(files, jobId);
      // Warnings are emitted on the next tick.
      await new Promise((resolve) => setImmediate(resolve));
      const setupWarnings = warnings.filter(
        (warning) => warning.code === 'FILEVORA_TELEMETRY_SETUP',
      );
      assert.equal(setupWarnings.length, 1);
      assert.equal(setupWarnings[0]?.message.includes(dir), false);
    } finally {
      process.off('warning', onWarning);
      await files.close();
      if (pid) await waitFor(() => !alive(pid), 15_000, 'the child to exit');
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'autospawned child with a throwing setup module: the host gets a warning instead of silence',
  { skip: !hasRedis && 'needs REDIS_URL', timeout: 60_000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-child-throws-'));
    const throwing = path.join(dir, 'throws.mjs');
    writeFileSync(throwing, "throw new Error('setup exploded');\n");
    const warnings: Array<Error & { code?: string }> = [];
    const onWarning = (warning: Error & { code?: string }) =>
      warnings.push(warning);
    process.on('warning', onWarning);
    const stack = await workerStack(dir, {
      processing: { mode: 'worker', spawn: 'on-demand' },
      telemetry: { setupModule: throwing },
    });
    const files = stack.files;
    try {
      await uploadPng(files);
      await waitFor(
        () =>
          warnings.some(
            (warning) =>
              warning.code === 'FILEVORA_TELEMETRY_SETUP' &&
              /exited with code 1/.test(warning.message),
          ),
        15_000,
        'the setup failure warning',
      );
      assert.equal(
        warnings.some((warning) => warning.message.includes(dir)),
        false,
      );
    } finally {
      process.off('warning', onWarning);
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
