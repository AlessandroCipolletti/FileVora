import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { askGemini } from '../dist/descriptions/gemini.js';
import { ERROR_CATALOG } from '../dist/errors/catalog.js';
import { startSegmentUploader } from '../dist/hls/uploader.js';
import {
  type FfmpegOperation,
  probeFfmpegHlsSupport,
  runFfmpeg,
} from '../dist/processors/ffmpeg.js';
import {
  renderPdfFirstPage,
  renderPdfPage,
} from '../dist/processors/pdf-preview.js';
import { convertOfficeToPdf } from '../dist/processors/pdf-tools.js';
import { verifyWebhookSignature } from '../dist/server/index.js';
import { createS3Storage } from '../dist/storage/s3.js';
import { TELEMETRY_ATTRIBUTES } from '../dist/telemetry/catalog.js';
import { telemetryFor } from '../dist/telemetry/index.js';
import {
  createTestFiles,
  sampleMp4,
  samplePdf,
  samplePng,
  uploadBytes,
  type TestFiles,
} from '../dist/testing/index.js';
import type { StorageDriver } from '../dist/types/index.js';
import { postWebhook } from '../dist/webhooks/deliver.js';
import { createMockGemini } from './search-helpers.ts';
import { installContextManager, memoryTracing } from './telemetry-helpers.ts';

/**
 * Step 04: processing, storage, AI, and webhook spans (ADR 0037 D5/D10/D14).
 * An explicit in-memory tracer provider; uploads run in sync mode
 * (`createTestFiles`), so the job span is a child of the upload operation.
 * Direct helper calls run inside a parent span of their own handle, which is
 * what puts the handle in the context (`currentTelemetry()`).
 */

const tracing = memoryTracing();
const hostTracer = tracing.provider.getTracer('host-app');
let restoreContext: () => void;

const hasRedis = Boolean(process.env.REDIS_URL);
const binaryRuns = (command: string, args: string[]) => {
  const result = spawnSync(command, args, { stdio: 'ignore' });
  return result.error === undefined && result.status === 0;
};
const hasFfmpeg =
  binaryRuns('ffmpeg', ['-version']) && binaryRuns('ffprobe', ['-version']);
const hasPdftoppm = binaryRuns('pdftoppm', ['-v']);
const hasSoffice = binaryRuns('soffice', ['--version']);
const SLOW = { timeout: 240_000 };

before(() => {
  restoreContext = installContextManager();
});

after(async () => {
  await tracing.shutdown();
  restoreContext();
});

beforeEach(() => tracing.reset());

const spans = () => tracing.spans();
const named = (name: string) => spans().filter((span) => span.name === name);
const idOf = (span: ReadableSpan) => span.spanContext().spanId;
const childrenOf = (parent: ReadableSpan) =>
  spans().filter((span) => span.parentSpanContext?.spanId === idOf(parent));

/** Every attribute and event value of the given spans, as one string. */
function dump(list: ReadableSpan[]): string {
  return JSON.stringify(
    list.map((span) => ({
      name: span.name,
      attributes: span.attributes,
      events: span.events.map((event) => ({
        name: event.name,
        attributes: event.attributes,
      })),
    })),
  );
}

function one(name: string): ReadableSpan {
  const found = named(name);
  assert.equal(found.length, 1, `exactly one ${name}`);
  return found[0] as ReadableSpan;
}

/** A handle for direct helper calls, with its own parent span. */
function handle(extra: { propagateWebhooks?: boolean } = {}) {
  return telemetryFor({
    env: 'test',
    telemetry: {
      enabled: true,
      recordIds: true,
      recordTenant: false,
      metricTenantAttribute: false,
      segmentSpans: false,
      propagateWebhooks: extra.propagateWebhooks ?? false,
      tracerProvider: tracing.provider,
    },
  });
}

/** Run `fn` under a `filevora.job.process` span; returns that span. */
async function underJob(
  fn: () => Promise<unknown>,
): Promise<{ job: ReadableSpan; error?: unknown }> {
  let error: unknown;
  await handle()
    .span('filevora.job.process', {}, async () => {
      try {
        await fn();
      } catch (caught) {
        error = caught;
      }
    })
    .catch(() => undefined);
  const job = named('filevora.job.process').at(-1) as ReadableSpan;
  return { job, ...(error !== undefined ? { error } : {}) };
}

async function harness(
  overrides: Parameters<typeof createTestFiles>[0] = {},
): Promise<TestFiles> {
  return createTestFiles({
    ...overrides,
    telemetry: { tracerProvider: tracing.provider, ...overrides.telemetry },
  });
}

/** Spans of the storage layer must never carry keys, buckets, or presigned URLs. */
function assertStoragePrivacy(fileIds: string[]): void {
  const storage = spans().filter((span) =>
    span.name.startsWith('filevora.storage.'),
  );
  assert.ok(storage.length > 0, 'storage spans exist');
  const text = dump(storage);
  for (const forbidden of ['filevora-test', 'X-Amz-', 'tenant-test']) {
    assert.ok(!text.includes(forbidden), `no ${forbidden} in storage spans`);
  }
  for (const id of fileIds) {
    assert.ok(!text.includes(id), 'no file id (object keys embed it)');
  }
  for (const span of storage) {
    assert.equal(span.kind, SpanKind.CLIENT);
    for (const value of Object.values(span.attributes)) {
      if (typeof value === 'string') {
        assert.ok(!value.includes('/'), `no key-like value: ${value}`);
      }
    }
  }
}

test(
  'image upload: job.process has sharp, storage.put and storage.get children; no keys or bucket',
  { skip: !hasRedis && 'needs REDIS_URL', ...SLOW },
  async () => {
    const files = await harness();
    try {
      const png = await uploadBytes(files, samplePng(), 'p.png', 'image/png');
      assert.notEqual(png.processingState, 'failed');
      const job = named('filevora.job.process').find((span) =>
        childrenOf(span).some(
          (child) => child.name === 'filevora.processing.sharp',
        ),
      );
      assert.ok(job, 'a job span with a sharp child');
      const children = childrenOf(job).map((span) => span.name);
      assert.ok(children.includes('filevora.storage.put'), children.join());
      assert.ok(children.includes('filevora.storage.get'), children.join());
      const sharp = childrenOf(job).find(
        (span) => span.name === 'filevora.processing.sharp',
      ) as ReadableSpan;
      assert.equal(sharp.attributes['filevora.processing.step'], 'sharp');
      assert.equal(sharp.attributes['filevora.outcome'], 'success');
      assert.equal(sharp.kind, SpanKind.INTERNAL);
      const put = childrenOf(job).find(
        (span) => span.name === 'filevora.storage.put',
      ) as ReadableSpan;
      assert.equal(put.attributes['filevora.storage.operation'], 'put');
      assert.equal(put.attributes['filevora.outcome'], 'success');
      assert.ok(Number(put.attributes['filevora.bytes']) > 0);
      // Storage spans carry no processing step attribute (not in their catalog entry).
      assert.equal(put.attributes['filevora.processing.step'], undefined);
      assertStoragePrivacy([png.id]);
    } finally {
      await files.close();
    }
  },
);

test('storage: a missing object is a success, batches are one span, presigners open none', async () => {
  const files = await harness();
  try {
    const driver = createS3Storage(files.files.config.storage.s3);
    const { job, error } = await underJob(async () => {
      assert.equal(await driver.headObject('tenant-secret/missing.bin'), null);
      await driver.putObject({
        key: 'tenant-secret/file_1.bin',
        body: new Uint8Array([1, 2, 3]),
        contentType: 'application/octet-stream',
      });
      assert.equal(
        (await driver.getObjectRange('tenant-secret/file_1.bin', 0, 1))
          .byteLength,
        2,
      );
      // get = time to first byte: the span has ended before the body is
      // read, and the stream reaches the caller untouched.
      const stream = await driver.getObject('tenant-secret/file_1.bin');
      assert.equal(named('filevora.storage.get').length, 1);
      assert.deepEqual(
        [...new Uint8Array(await new Response(stream).arrayBuffer())],
        [1, 2, 3],
      );
      assert.equal((await driver.list('tenant-secret/')).length, 1);
      const signed = await driver.signDownload?.({
        key: 'tenant-secret/file_1.bin',
        contentType: 'application/octet-stream',
        expiresInSeconds: 60,
      });
      assert.ok(signed?.url.includes('X-Amz-'));
      const removed = await driver.deleteObjects?.([
        'tenant-secret/file_1.bin',
        'tenant-secret/missing.bin',
      ]);
      assert.equal(removed?.errors.length, 0);
    });
    assert.equal(error, undefined);
    const names = childrenOf(job).map((span) => span.name);
    assert.deepEqual(names, [
      'filevora.storage.head',
      'filevora.storage.put',
      'filevora.storage.get_range',
      'filevora.storage.get',
      'filevora.storage.list',
      'filevora.storage.delete_batch',
    ]);
    const byName = (name: string) =>
      childrenOf(job).find((span) => span.name === name) as ReadableSpan;
    const head = byName('filevora.storage.head');
    assert.equal(head.status.code, SpanStatusCode.UNSET);
    assert.equal(head.attributes['filevora.outcome'], 'success');
    assert.equal(
      byName('filevora.storage.put').attributes['filevora.bytes'],
      3,
    );
    assert.equal(
      byName('filevora.storage.get_range').attributes['filevora.bytes'],
      2,
    );
    assert.equal(
      byName('filevora.storage.list').attributes['filevora.count'],
      1,
    );
    assert.equal(
      byName('filevora.storage.delete_batch').attributes['filevora.count'],
      2,
    );
    assertStoragePrivacy(['tenant-secret', 'file_1']);
    // Outside any Filevora span the driver goes straight through: no spans.
    tracing.reset();
    assert.equal(await driver.headObject('tenant-secret/missing.bin'), null);
    assert.deepEqual(spans(), []);
    await driver.close?.();
  } finally {
    await files.close();
  }
});

test('storage: an S3 failure fails the span with the code only', async () => {
  const files = await harness();
  // Nothing listens on the discard port: a network error from the SDK.
  const driver = createS3Storage({
    ...files.files.config.storage.s3,
    endpoint: 'http://127.0.0.1:9',
    bucket: 'filevora-missing-bucket',
  });
  try {
    const { error } = await underJob(() =>
      driver.putObject({
        key: 'tenant-secret/file_2.bin',
        body: new Uint8Array([1]),
        contentType: 'application/octet-stream',
      }),
    );
    assert.ok(error, 'the S3 error still reaches the caller');
    const put = one('filevora.storage.put');
    assert.equal(put.status.code, SpanStatusCode.ERROR);
    assert.equal(put.attributes['filevora.outcome'], 'error');
    assert.equal(put.attributes['error.type'], '_OTHER');
    const text = dump(spans());
    assert.ok(!text.includes('filevora-missing-bucket'));
    assert.ok(!text.includes('tenant-secret'));
    assert.ok(!text.includes('127.0.0.1'));
  } finally {
    await driver.close?.();
    await files.close();
  }
});

test(
  'video upload: probe and ffmpeg spans name the operation, never arguments or paths',
  { skip: (!hasRedis || !hasFfmpeg) && 'needs REDIS_URL and ffmpeg', ...SLOW },
  async () => {
    const files = await harness();
    try {
      const video = await uploadBytes(
        files,
        await sampleMp4(),
        'secret-clip.mp4',
        'video/mp4',
      );
      assert.notEqual(video.processingState, 'failed');
      const probes = named('filevora.processing.probe');
      assert.ok(probes.length > 0, 'probe spans');
      assert.equal(probes[0]?.attributes['filevora.processing.step'], 'probe');
      const ffmpeg = named('filevora.processing.ffmpeg');
      assert.ok(
        ffmpeg.some(
          (span) =>
            span.attributes['filevora.ffmpeg.operation'] === 'transcode',
        ),
        JSON.stringify(ffmpeg.map((span) => span.attributes)),
      );
      for (const span of [...probes, ...ffmpeg]) {
        assert.equal(span.attributes['filevora.outcome'], 'success');
        assert.equal(span.status.code, SpanStatusCode.UNSET);
      }
      const text = dump([...probes, ...ffmpeg]);
      for (const forbidden of [
        '-i',
        '/tmp',
        tmpdir(),
        video.id,
        'secret-clip',
        'libx264',
      ]) {
        assert.ok(!text.includes(forbidden), `no ${forbidden}`);
      }
      assertStoragePrivacy([video.id]);
    } finally {
      await files.close();
    }
  },
);

test(
  'pdf preview renders under a poppler span',
  { skip: !hasPdftoppm && 'needs pdftoppm' },
  async () => {
    const { job } = await underJob(async () => {
      const preview = await renderPdfFirstPage(await samplePdf());
      assert.equal(preview.available, true);
    });
    const poppler = childrenOf(job).filter(
      (span) => span.name === 'filevora.processing.poppler',
    );
    assert.equal(poppler.length, 1);
    assert.equal(poppler[0]?.attributes['filevora.processing.step'], 'poppler');
    assert.equal(poppler[0]?.attributes['filevora.outcome'], 'success');
  },
);

test('a missing pdftoppm or soffice fails its step span with the code only', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-missing-'));
  try {
    const { job, error } = await underJob(() =>
      renderPdfPage({
        pdfPath: path.join(dir, 'secret.pdf'),
        page: 1,
        dpi: 72,
        timeoutMs: 5000,
        binary: 'filevora-missing-pdftoppm',
      }),
    );
    assert.ok(error, 'renderPdfPage still throws');
    const poppler = childrenOf(job).find(
      (span) => span.name === 'filevora.processing.poppler',
    ) as ReadableSpan;
    assert.equal(poppler.attributes['error.type'], 'PROCESSOR_UNAVAILABLE');
    assert.equal(poppler.attributes['filevora.outcome'], 'error');

    // The lenient first-page preview resolves `unavailable` but the span records it.
    tracing.reset();
    const lenient = await underJob(async () => {
      const preview = await renderPdfFirstPage(
        await samplePdf(),
        'filevora-missing-pdftoppm',
      );
      assert.equal(preview.available, false);
    });
    const soft = childrenOf(lenient.job).find(
      (span) => span.name === 'filevora.processing.poppler',
    ) as ReadableSpan;
    assert.equal(soft.attributes['filevora.outcome'], 'error');
    assert.equal(soft.attributes['error.type'], 'PROCESSOR_UNAVAILABLE');

    tracing.reset();
    const office = await underJob(() =>
      convertOfficeToPdf({
        sourcePath: path.join(dir, 'secret.docx'),
        timeoutMs: 5000,
        binary: 'filevora-missing-soffice',
      }),
    );
    assert.ok(office.error);
    const soffice = childrenOf(office.job).find(
      (span) => span.name === 'filevora.processing.soffice',
    ) as ReadableSpan;
    assert.equal(soffice.attributes['filevora.processing.step'], 'soffice');
    assert.equal(soffice.attributes['error.type'], 'PROCESSOR_UNAVAILABLE');
    const text = dump(spans());
    assert.ok(!text.includes('secret'), 'no source path');
    assert.ok(!text.includes('filevora-missing'), 'no binary path');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A POSIX shell script standing in for a binary (soffice, ffmpeg). */
function stubBinary(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

const POSIX = process.platform !== 'win32';

test(
  'soffice: a stubbed LibreOffice converts under a successful span; a non-zero exit fails it',
  { skip: !POSIX && 'needs a POSIX shell' },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-soffice-'));
    try {
      // Same CLI contract as LibreOffice: --headless --convert-to pdf --outdir DIR SOURCE.
      const ok = stubBinary(
        dir,
        'soffice-ok',
        'base=$(basename "$6"); printf "%%PDF-1.4 stub" > "$5/${base%.*}.pdf"',
      );
      const source = path.join(dir, 'secret-memo.docx');
      writeFileSync(source, 'not really a docx');
      const { job, error } = await underJob(async () => {
        const pdf = await convertOfficeToPdf({
          sourcePath: source,
          timeoutMs: 10_000,
          binary: ok,
        });
        assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
      });
      assert.equal(error, undefined);
      const soffice = childrenOf(job).filter(
        (span) => span.name === 'filevora.processing.soffice',
      );
      assert.equal(soffice.length, 1);
      assert.equal(
        soffice[0]?.attributes['filevora.processing.step'],
        'soffice',
      );
      assert.equal(soffice[0]?.attributes['filevora.outcome'], 'success');
      assert.equal(soffice[0]?.status.code, SpanStatusCode.UNSET);

      tracing.reset();
      const bad = stubBinary(dir, 'soffice-bad', 'exit 3');
      const failed = await underJob(() =>
        convertOfficeToPdf({
          sourcePath: source,
          timeoutMs: 10_000,
          binary: bad,
        }),
      );
      assert.ok(failed.error);
      assert.equal(
        (failed.error as { code?: string }).code,
        'PROCESSOR_UNAVAILABLE',
      );
      const span = one('filevora.processing.soffice');
      assert.equal(span.attributes['filevora.outcome'], 'error');
      assert.equal(span.attributes['error.type'], 'PROCESSOR_UNAVAILABLE');
      const text = dump(spans());
      assert.ok(!text.includes('secret-memo'), 'no source path');
      assert.ok(!text.includes(dir), 'no binary or output path');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'ffmpeg: an aborted run rejects CANCELLED and its step outcome is cancelled, not error',
  { skip: !POSIX && 'needs a POSIX shell' },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-ffstub-'));
    try {
      const slow = stubBinary(dir, 'ffmpeg-slow', 'exec sleep 30');
      const abort = new AbortController();
      const { error } = await underJob(() => {
        const run = runFfmpeg(slow, ['-i', 'secret.mp4'], {
          timeoutMs: 20_000,
          signal: abort.signal,
          operation: 'transcode',
        });
        setTimeout(() => abort.abort(), 50);
        return run;
      });
      assert.equal((error as { code?: string }).code, 'CANCELLED');
      const span = one('filevora.processing.ffmpeg');
      assert.equal(span.attributes['filevora.ffmpeg.operation'], 'transcode');
      assert.equal(span.attributes['filevora.outcome'], 'cancelled');
      assert.equal(span.status.code, SpanStatusCode.UNSET);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('filevora.ffmpeg.operation: the FfmpegOperation type matches the catalog values', () => {
  const OPERATIONS = [
    'transcode',
    'audio',
    'poster',
    'thumbnails',
    'sprite',
    'frames',
    'waveform',
    'hls',
    'recipe',
    'transform',
    'other',
  ] as const satisfies readonly FfmpegOperation[];
  // Compile-time: every FfmpegOperation is listed above.
  const complete: [
    Exclude<FfmpegOperation, (typeof OPERATIONS)[number]>,
  ] extends [never]
    ? true
    : false = true;
  assert.equal(complete, true);
  const spec = TELEMETRY_ATTRIBUTES.find(
    (item) => item.key === 'filevora.ffmpeg.operation',
  ) as { values?: readonly string[] } | undefined;
  assert.deepEqual([...(spec?.values ?? [])].sort(), [...OPERATIONS].sort());
});

test(
  'office conversion runs under a soffice span',
  { skip: !hasSoffice && 'needs soffice', ...SLOW },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-office-'));
    try {
      const source = path.join(dir, 'note.txt');
      writeFileSync(source, 'Hello office.\n');
      const { job, error } = await underJob(() =>
        convertOfficeToPdf({ sourcePath: source, timeoutMs: 120_000 }),
      );
      assert.equal(error, undefined);
      const soffice = childrenOf(job).find(
        (span) => span.name === 'filevora.processing.soffice',
      ) as ReadableSpan;
      assert.equal(soffice.attributes['filevora.outcome'], 'success');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

const PROMPT = 'SECRET-PROMPT-TEXT describe this asset';
const API_KEY = 'fake-gemini-key-1234567890';

function geminiFetch(seen: string[]): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    seen.push(url);
    if (init?.method === 'DELETE') return new Response(null, { status: 200 });
    if (url.includes('/upload/')) {
      return new Response(
        JSON.stringify({
          file: { name: 'files/secret-file', uri: 'https://gemini.example/f1' },
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    description_long: 'SECRET-RESPONSE long',
                    description_short: 'SECRET-RESPONSE short',
                    tags: [{ category: 'subject', tag: 'hill' }],
                  }),
                },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 11,
          candidatesTokenCount: 7,
          totalTokenCount: 18,
        },
      }),
      { status: 200 },
    );
  };
}

test('Gemini: ai.describe records model, inline flag and token usage, never content', async () => {
  const seen: string[] = [];
  const request = {
    apiKey: API_KEY,
    model: 'gemini-3.5-flash-lite',
    mimeType: 'image/png',
    bytes: samplePng(),
    prompt: PROMPT,
    retryDelayMs: 0,
    fetchImpl: geminiFetch(seen),
  };
  const { job, error } = await underJob(async () => {
    const result = await askGemini(request);
    assert.equal(result.descriptionShort, 'SECRET-RESPONSE short');
  });
  assert.equal(error, undefined);
  const describe = one('filevora.ai.describe');
  assert.equal(describe.parentSpanContext?.spanId, idOf(job));
  assert.equal(describe.kind, SpanKind.CLIENT);
  assert.equal(
    describe.attributes['gen_ai.operation.name'],
    'generate_content',
  );
  assert.equal(
    describe.attributes['gen_ai.request.model'],
    'gemini-3.5-flash-lite',
  );
  assert.equal(describe.attributes['gen_ai.usage.input_tokens'], 11);
  assert.equal(describe.attributes['gen_ai.usage.output_tokens'], 7);
  assert.equal(describe.attributes['filevora.ai.inline'], true);
  assert.equal(describe.attributes['filevora.outcome'], 'success');
  // Not a processing span: no step attribute (not in its catalog entry).
  assert.equal(describe.attributes['filevora.processing.step'], undefined);

  // Uploaded (not inline): one span covers upload, generate and delete.
  tracing.reset();
  await underJob(() => askGemini({ ...request, inlineMaxBytes: 1 }));
  const uploaded = one('filevora.ai.describe');
  assert.equal(uploaded.attributes['filevora.ai.inline'], false);
  assert.ok(seen.some((url) => url.includes('/upload/')));

  const text = dump(spans());
  for (const forbidden of [
    'SECRET',
    API_KEY,
    'googleapis',
    'gemini.example',
    'files/',
  ]) {
    assert.ok(!text.includes(forbidden), `no ${forbidden}`);
  }
});

test('Gemini errors fail the span with the code only', async () => {
  const { error } = await underJob(() =>
    askGemini({
      apiKey: API_KEY,
      model: 'gemini-3.5-flash-lite',
      mimeType: 'image/png',
      bytes: samplePng(),
      prompt: PROMPT,
      retryDelayMs: 0,
      fetchImpl: async () =>
        new Response(`{"error":{"message":"bad key ${API_KEY}"}}`, {
          status: 400,
        }),
    }),
  );
  assert.ok(error);
  const describe = one('filevora.ai.describe');
  assert.equal(describe.status.code, SpanStatusCode.ERROR);
  assert.equal(describe.attributes['error.type'], '_OTHER');
  assert.equal(describe.attributes['filevora.outcome'], 'error');
  assert.ok(!dump(spans()).includes(API_KEY));
});

// ---- Webhooks (prompt test 7) ----

interface Receiver {
  url: string;
  requests: Array<{ headers: IncomingHttpHeaders; body: string }>;
  status: number;
  close(): Promise<void>;
}

async function receiver(): Promise<Receiver> {
  const state = {
    requests: [] as Receiver['requests'],
    status: 200,
  };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      state.requests.push({
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      response.writeHead(state.status).end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/hooks/secret-path?token=secret-query`,
    get requests() {
      return state.requests;
    },
    get status() {
      return state.status;
    },
    set status(value: number) {
      state.status = value;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const WEBHOOK_SECRET = 'whsec-filevora-test-secret';

async function deliver(
  files: TestFiles,
  target: Receiver,
): Promise<{ error?: unknown }> {
  // Inside a host span, like a worker with host instrumentation would be.
  return hostTracer.startActiveSpan('host-job', async (span) => {
    try {
      await postWebhook({
        url: target.url,
        secret: WEBHOOK_SECRET,
        event: 'upload.completed',
        body: JSON.stringify({ event: 'upload.completed', id: 'evt_1' }),
        config: files.files.config,
      });
      return {};
    } catch (error) {
      return { error };
    } finally {
      span.end();
    }
  });
}

test('webhooks: no traceparent by default; the deliver span records status and event only', async () => {
  const target = await receiver();
  const files = await harness({ webhooks: { allowLoopback: true } });
  try {
    const { error } = await deliver(files, target);
    assert.equal(error, undefined);
    assert.equal(target.requests.length, 1);
    const headers = target.requests[0]?.headers ?? {};
    assert.equal(headers.traceparent, undefined);
    assert.equal(headers.tracestate, undefined);
    assert.equal(headers.baggage, undefined);
    const span = one('filevora.webhook.deliver');
    assert.equal(span.kind, SpanKind.CLIENT);
    assert.equal(span.attributes['http.response.status_code'], 200);
    assert.equal(span.attributes['filevora.webhook.event'], 'upload.completed');
    assert.equal(span.attributes['filevora.outcome'], 'succeeded');
    const text = dump(spans());
    for (const forbidden of [
      '127.0.0.1',
      'secret-path',
      'secret-query',
      WEBHOOK_SECRET,
      'evt_1',
    ]) {
      assert.ok(!text.includes(forbidden), `no ${forbidden}`);
    }
  } finally {
    await files.close();
    await target.close();
  }
});

test('webhooks: propagateWebhooks adds traceparent of the deliver span; the signature still verifies', async () => {
  const target = await receiver();
  const files = await harness({
    webhooks: { allowLoopback: true },
    telemetry: { propagateWebhooks: true },
  });
  try {
    const { error } = await deliver(files, target);
    assert.equal(error, undefined);
    const request = target.requests[0];
    assert.ok(request);
    const traceparent = String(request.headers.traceparent ?? '');
    const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0[01]$/.exec(traceparent);
    assert.ok(match, `traceparent: ${traceparent}`);
    const span = one('filevora.webhook.deliver');
    assert.equal(match[1], span.spanContext().traceId);
    assert.equal(match[2], span.spanContext().spanId);
    assert.equal(request.headers.baggage, undefined);
    assert.equal(
      verifyWebhookSignature({
        secret: WEBHOOK_SECRET,
        body: request.body,
        timestamp: String(request.headers['x-filevora-timestamp']),
        signature: String(request.headers['x-filevora-signature']),
      }),
      true,
    );
  } finally {
    await files.close();
    await target.close();
  }
});

test('webhooks: a 500 answer fails the deliver span; telemetry off sends no traceparent', async () => {
  const target = await receiver();
  target.status = 500;
  const files = await harness({
    webhooks: { allowLoopback: true },
    telemetry: { propagateWebhooks: true },
  });
  const off = await harness({
    webhooks: { allowLoopback: true },
    telemetry: { enabled: false, propagateWebhooks: true },
  });
  try {
    const { error } = await deliver(files, target);
    assert.ok(error, 'postWebhook still throws so the job retries');
    const span = one('filevora.webhook.deliver');
    assert.equal(span.status.code, SpanStatusCode.ERROR);
    assert.equal(span.attributes['http.response.status_code'], 500);
    assert.equal(span.attributes['filevora.outcome'], 'failed');
    assert.equal(span.attributes['error.type'], 'WEBHOOK_DELIVERY_FAILED');
    assert.equal(
      span.attributes['filevora.error.code'],
      'WEBHOOK_DELIVERY_FAILED',
    );
    // The exception carries the catalog message, never the status line.
    assert.equal(
      span.events[0]?.attributes?.['exception.message'],
      ERROR_CATALOG.WEBHOOK_DELIVERY_FAILED.message,
    );

    tracing.reset();
    target.status = 200;
    const before = target.requests.length;
    const quiet = await deliver(off, target);
    assert.equal(quiet.error, undefined);
    assert.equal(target.requests[before]?.headers.traceparent, undefined);
    assert.deepEqual(
      spans().filter((item) => item.name.startsWith('filevora.')),
      [],
    );
  } finally {
    await files.close();
    await off.close();
    await target.close();
  }
});

// ---- HLS (needs FFmpeg with the hls muxer, fMP4, libx264, aac) ----

test(
  'HLS: one publish and one upload span; segment PUTs open no storage spans',
  { skip: (!hasRedis || !hasFfmpeg) && 'needs REDIS_URL and ffmpeg', ...SLOW },
  async (t) => {
    const support = await probeFfmpegHlsSupport();
    if (
      !support.hlsMuxer ||
      !support.fmp4 ||
      !support.libx264 ||
      !support.aac ||
      !support.versionOk
    ) {
      t.skip('ffmpeg lacks HLS support');
      return;
    }
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-hls-'));
    const clip = path.join(dir, 'clip.mp4');
    const made = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=640x360:rate=30:duration=10',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=10',
        '-shortest',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        clip,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(made.status, 0, made.stderr);
    const files = await harness({
      hls: { defaultRenditions: [360], segmentSeconds: 2 },
    });
    try {
      const body = new Uint8Array(readFileSync(clip));
      const ctx = { principal: files.principal };
      const session = await files.files.createUpload(
        {
          filename: 'clip.mp4',
          mimeType: 'video/mp4',
          bytes: body.byteLength,
          preset: 'video-hls',
        },
        ctx,
      );
      for (let part = 1; part <= session.partCount; part += 1) {
        const start = (part - 1) * session.partSize;
        await files.files.writePart(
          session.id,
          part,
          body.subarray(start, start + session.partSize),
          ctx,
        );
      }
      const file = await files.files.completeUpload(session.id, {}, ctx);
      assert.notEqual(file.processingState, 'failed');
      const publish = one('filevora.hls.publish');
      const upload = one('filevora.hls.upload');
      assert.equal(upload.parentSpanContext?.spanId, idOf(publish));
      const segments = Number(upload.attributes['filevora.hls.segments']);
      assert.ok(segments >= 4, `segments: ${segments}`);
      assert.equal(publish.attributes['filevora.hls.segments'], segments);
      assert.ok(Number(publish.attributes['filevora.hls.renditions']) >= 1);
      assert.ok(Number(publish.attributes['filevora.bytes']) > 0);
      assert.ok(Number(upload.attributes['filevora.bytes']) > 0);
      // Only init segments and media playlists are PUT as spans under the
      // uploader; segments are suppressed.
      const puts = childrenOf(upload).filter(
        (span) => span.name === 'filevora.storage.put',
      );
      assert.ok(puts.length < segments, `${puts.length} < ${segments}`);
      const allPuts = named('filevora.storage.put');
      const parentName = (span: ReadableSpan) =>
        spans().find(
          (candidate) => idOf(candidate) === span.parentSpanContext?.spanId,
        )?.name;
      // Other PUTs are the upload's own chunk writes and the master playlist.
      const parents = allPuts.map(parentName);
      assert.ok(
        parents.every(
          (name) =>
            name === 'filevora.upload.write' ||
            name === 'filevora.upload.assemble' ||
            name === 'filevora.hls.upload' ||
            name === 'filevora.hls.publish',
        ),
        JSON.stringify(parents),
      );
      assert.equal(
        parents.filter((name) => name === 'filevora.hls.publish').length,
        1,
        'the master playlist PUT',
      );
      // The HLS encode is the generic FFmpeg span with operation hls.
      assert.equal(
        named('filevora.processing.ffmpeg').filter(
          (span) => span.attributes['filevora.ffmpeg.operation'] === 'hls',
        ).length,
        1,
      );
      assertStoragePrivacy([file.id]);
    } finally {
      await files.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

// ---- HLS segment uploader lifetime (no FFmpeg, in-memory storage) ----

function memoryStorage(failPut = false): {
  storage: StorageDriver;
  keys: string[];
} {
  const keys: string[] = [];
  const storage = {
    async putObject(input: { key: string; body: Uint8Array }) {
      if (failPut) throw new Error('disk full at s3://bucket/secret-key');
      keys.push(input.key);
      return {
        key: input.key,
        bytes: input.body.byteLength,
        etag: 'e',
        checksum: null,
      };
    },
  } as unknown as StorageDriver;
  return { storage, keys };
}

function hlsDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-seg-'));
  mkdirSync(path.join(dir, '360p'));
  for (const name of ['seg_00000.m4s', 'seg_00001.m4s', 'init.mp4']) {
    writeFileSync(path.join(dir, '360p', name), 'x'.repeat(10));
  }
  writeFileSync(path.join(dir, '360p', 'index.m3u8'), '#EXTM3U\n');
  return dir;
}

test('HLS uploader: flush ends one hls.upload span with counts; stop ends it too', async () => {
  const dir = hlsDir();
  try {
    const { storage, keys } = memoryStorage();
    let flushed: { segments: number; bytes: number } | undefined;
    const { job, error } = await underJob(async () => {
      const uploader = startSegmentUploader({
        storage,
        outDir: dir,
        keyFor: (sub) => `tenant-secret/${sub}`,
        pollMs: 10,
      });
      flushed = await uploader.flush();
      // A later stop (the publish `finally`) does not reopen anything.
      await uploader.stop();
    });
    assert.equal(error, undefined);
    assert.equal(flushed?.segments, 2);
    assert.equal(keys.length, 4);
    const upload = one('filevora.hls.upload');
    assert.equal(upload.parentSpanContext?.spanId, idOf(job));
    assert.equal(upload.attributes['filevora.hls.segments'], 2);
    assert.equal(upload.attributes['filevora.bytes'], flushed?.bytes);

    // Cancel path: only `stop()` is called; the span still ends.
    tracing.reset();
    const second = hlsDir();
    const cancelled = await underJob(async () => {
      const uploader = startSegmentUploader({
        storage,
        outDir: second,
        keyFor: (sub) => sub,
        pollMs: 10,
      });
      await uploader.stop();
    }).finally(() => rmSync(second, { recursive: true, force: true }));
    assert.equal(cancelled.error, undefined);
    assert.equal(named('filevora.hls.upload').length, 1);
    assert.ok(!dump(spans()).includes('tenant-secret'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HLS uploader: a failed PUT rejects flush with the same STORAGE_UNAVAILABLE error and fails the span', async () => {
  const dir = hlsDir();
  try {
    const { storage } = memoryStorage(true);
    let caught: unknown;
    let reported: unknown;
    const { error } = await underJob(async () => {
      const uploader = startSegmentUploader({
        storage,
        outDir: dir,
        keyFor: (sub) => sub,
        pollMs: 10,
        onError: (failure) => {
          reported = failure;
        },
      });
      try {
        await uploader.flush();
      } catch (failure) {
        caught = failure;
      }
      assert.equal(uploader.errors()[0], reported);
    });
    assert.equal(error, undefined);
    assert.equal((caught as { code?: string }).code, 'STORAGE_UNAVAILABLE');
    const upload = one('filevora.hls.upload');
    assert.equal(upload.status.code, SpanStatusCode.ERROR);
    assert.equal(upload.attributes['error.type'], 'STORAGE_UNAVAILABLE');
    assert.ok(!dump(spans()).includes('secret-key'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Embeddings ----

test(
  'semantic search: the query embedding is a filevora.ai.embed child of filevora.file.list',
  { skip: !hasRedis && 'needs REDIS_URL', ...SLOW },
  async () => {
    const gemini = createMockGemini();
    const files = await harness({
      descriptions: {
        apiKey: 'test-key',
        fetchImpl: gemini.fetchImpl,
        retryDelayMs: 0,
        enabled: true,
      },
    });
    try {
      const ctx = { principal: files.principal };
      const text = new TextEncoder().encode('A dog plays in the park.');
      const dog = await uploadBytes(files, text, 'dog.csv', 'text/csv');
      assert.equal(dog.description?.status, 'done');
      // The worker-side document embedding has its own span too.
      assert.ok(named('filevora.ai.embed').length >= 1);
      tracing.reset();
      const SECRET_QUERY = 'animali-segreti che giocano';
      await files.files.semanticSearch({ query: SECRET_QUERY }, ctx);
      const list = one('filevora.file.list');
      const embed = one('filevora.ai.embed');
      assert.equal(embed.parentSpanContext?.spanId, idOf(list));
      assert.equal(embed.kind, SpanKind.CLIENT);
      assert.equal(embed.attributes['gen_ai.operation.name'], 'embeddings');
      assert.equal(
        embed.attributes['gen_ai.request.model'],
        'gemini-embedding-2',
      );
      assert.ok(!dump(spans()).includes('segreti'), 'no query text');
    } finally {
      await files.close();
    }
  },
);
