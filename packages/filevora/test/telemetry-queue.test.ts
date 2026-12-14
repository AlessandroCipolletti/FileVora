import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import {
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { Redis } from 'ioredis';
import type { FilesOptions } from '../dist/config/schema.js';
import { ERROR_CATALOG } from '../dist/errors/catalog.js';
import { createFilesHandler } from '../dist/http/index.js';
import {
  processingQueue,
  processingQueueName,
  queueScope,
  readProcessingJob,
} from '../dist/queue/processing-queue.js';
import type { Files } from '../dist/server/index.js';
import {
  createTestFiles,
  sampleMp4,
  samplePng,
} from '../dist/testing/index.js';
import {
  flushJobTraceLinks,
  readJobTraceLink,
  rememberJobTraceLink,
  writeJobTraceLink,
} from '../dist/queue/telemetry-links.js';
import { runWorker } from '../dist/worker/run.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack, TEST_REDIS_URL } from './local-stack.ts';
import { installContextManager, memoryTracing } from './telemetry-helpers.ts';

/**
 * Step 03a: trace context across the real BullMQ queue (ADR 0037 D6/D7).
 * The worker runs in-process (`runWorker`) and shares the global tracer
 * provider, so producer and consumer spans land in one in-memory exporter.
 */

const BASE = '/api/files';
const principal = { id: 'user-otel-queue', tenantId: 'tenant-otel-queue' };
const ctx = { principal };
const tracing = memoryTracing();
const hostTracer = tracing.provider.getTracer('host-app');
const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/;
let restoreContext: () => void;

const hasRedis = Boolean(process.env.REDIS_URL);
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

/** Host baggage that must never reach job data in Redis. */
const SECRET_BAGGAGE = 'baggage-secret-value';

function useGlobals(): void {
  trace.setGlobalTracerProvider(tracing.provider);
  // The NodeSDK default: trace context plus baggage.
  propagation.setGlobalPropagator(
    new CompositePropagator({
      propagators: [
        new W3CTraceContextPropagator(),
        new W3CBaggagePropagator(),
      ],
    }),
  );
}

before(() => {
  restoreContext = installContextManager();
  useGlobals();
});

after(async () => {
  await tracing.shutdown();
  restoreContext();
});

beforeEach(() => tracing.reset());

const spans = () => tracing.spans();
const named = (name: string) => spans().filter((span) => span.name === name);
const byJob = (name: string, jobId: string) =>
  named(name).filter((span) => span.attributes['filevora.job.id'] === jobId);

function one(name: string, jobId: string): ReadableSpan {
  const found = byJob(name, jobId);
  assert.equal(found.length, 1, `exactly one ${name} for ${jobId}`);
  return found[0] as ReadableSpan;
}

function linkTypes(span: ReadableSpan): string[] {
  return span.links.map((link) =>
    String(link.attributes?.['filevora.link.type']),
  );
}

async function workerStack(dir: string, overrides: FilesOptions = {}) {
  return startLocalStack(dir, {
    queue: { leaseSeconds: 2, maxAttempts: 3 },
    ...overrides,
    processing: { mode: 'worker', spawn: 'never', ...overrides.processing },
  });
}

/** Run the worker in this process until one job finished. */
async function runOne(files: Files, extra: FilesOptions = {}): Promise<void> {
  await runWorker({
    once: true,
    options: { ...workerConfigOptions(files.config), ...extra },
  });
}

async function uploadBytes(
  files: Files,
  bytes: Uint8Array,
  mimeType: string,
  filename: string,
) {
  const session = await files.createUpload(
    { filename, mimeType, bytes: bytes.byteLength },
    ctx,
  );
  for (let offset = 0, part = 1; offset < bytes.byteLength; part += 1) {
    const end = Math.min(offset + session.partSize, bytes.byteLength);
    await files.writePart(session.id, part, bytes.subarray(offset, end), ctx);
    offset = end;
  }
  return files.completeUpload(session.id, {}, ctx);
}

function queuedData(files: Files, id: string) {
  return readProcessingJob({
    env: files.config.env,
    redisUrl: files.config.queue.redisUrl,
    id,
    scope: queueScope(files.config),
  });
}

async function hostRequest(
  handler: (request: Request) => Promise<Response>,
  method: string,
  pathname: string,
  init: { body?: string | Uint8Array; headers?: Record<string, string> } = {},
): Promise<Response> {
  const baggage = propagation.createBaggage({
    'user.email': { value: SECRET_BAGGAGE },
  });
  return hostTracer.startActiveSpan(
    method,
    { kind: SpanKind.SERVER },
    propagation.setBaggage(context.active(), baggage),
    async (span) => {
      try {
        const response = await handler(
          new Request(`http://app.test${BASE}${pathname}`, {
            method,
            ...init,
          }),
        );
        if (!response.headers.get('content-type')?.includes('event-stream')) {
          await response.clone().arrayBuffer();
        }
        return response;
      } finally {
        span.end();
      }
    },
  );
}

test(
  'HTTP image upload: enqueue PRODUCER under upload.complete; the worker CONSUMER span is a new trace linked to it',
  { skip: !hasRedis && 'needs REDIS_URL', timeout: 60_000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-queue-'));
    const stack = await workerStack(dir);
    const files = stack.files;
    try {
      const handler = createFilesHandler({
        files,
        authenticate: async () => principal,
        authorize: async () => true,
        policy: async () => ({}),
        basePath: BASE,
      });
      const png = samplePng();
      const created = await hostRequest(handler, 'POST', '/uploads', {
        body: JSON.stringify({
          filename: 'secret-name.png',
          mimeType: 'image/png',
          bytes: png.byteLength,
        }),
        headers: { 'content-type': 'application/json' },
      });
      const upload = (await created.json()) as { id: string };
      await hostRequest(handler, 'PUT', `/uploads/${upload.id}/parts/1`, {
        body: png,
      });
      const completed = await hostRequest(
        handler,
        'POST',
        `/uploads/${upload.id}/complete`,
        { body: '{}', headers: { 'content-type': 'application/json' } },
      );
      assert.equal(completed.status, 200);
      const { file } = (await completed.json()) as { file: { id: string } };
      const jobId = `preset_${file.id}`;

      const complete = named('filevora.upload.complete')[0] as ReadableSpan;
      const enqueue = one('filevora.job.enqueue', jobId);
      assert.equal(enqueue.kind, SpanKind.PRODUCER);
      assert.equal(
        enqueue.parentSpanContext?.spanId,
        complete.spanContext().spanId,
      );
      assert.equal(enqueue.attributes['messaging.system'], 'bullmq');
      assert.equal(enqueue.attributes['messaging.operation.type'], 'send');
      assert.equal(enqueue.attributes['messaging.operation.name'], 'add');
      assert.equal(enqueue.attributes['messaging.message.id'], jobId);
      assert.equal(enqueue.attributes['filevora.job.type'], 'preset');
      assert.equal(enqueue.attributes['filevora.file.id'], file.id);
      assert.equal(
        enqueue.attributes['messaging.destination.name'],
        processingQueueName('test', queueScope(files.config)),
      );

      // The carrier is top-level job data, never payload, never the jobs API.
      const queued = await queuedData(files, jobId);
      assert.ok(queued);
      assert.match(
        String(queued.data.telemetry?.carrier?.traceparent),
        TRACEPARENT,
      );
      assert.equal(
        queued.data.telemetry?.carrier?.traceparent?.split('-')[2],
        enqueue.spanContext().spanId,
      );
      assert.equal(queued.data.telemetry?.links, undefined);
      // W3C trace context only: the host's baggage never reaches Redis.
      assert.deepEqual(Object.keys(queued.data.telemetry?.carrier ?? {}), [
        'traceparent',
      ]);
      assert.equal(JSON.stringify(queued.data).includes(SECRET_BAGGAGE), false);
      assert.equal('telemetry' in queued.data.payload, false);
      assert.equal(JSON.stringify(queued.data.payload).includes('00-'), false);
      const publicJob = await files.getJob(jobId, ctx);
      assert.equal('telemetry' in publicJob, false);
      assert.equal(JSON.stringify(publicJob).includes('traceparent'), false);
      const listed = await files.listJobs(ctx, { fileId: file.id });
      assert.equal(JSON.stringify(listed).includes('traceparent'), false);

      await runOne(files);
      const job = await files.getJob(jobId, ctx);
      assert.equal(job.state, 'succeeded');
      const processed = one('filevora.job.process', jobId);
      assert.equal(processed.kind, SpanKind.CONSUMER);
      assert.equal(processed.parentSpanContext, undefined);
      assert.notEqual(
        processed.spanContext().traceId,
        enqueue.spanContext().traceId,
      );
      assert.equal(processed.links.length, 1);
      assert.equal(
        processed.links[0]?.context.spanId,
        enqueue.spanContext().spanId,
      );
      assert.equal(
        processed.links[0]?.context.traceId,
        enqueue.spanContext().traceId,
      );
      assert.deepEqual(linkTypes(processed), ['enqueue']);
      assert.equal(processed.attributes['messaging.system'], 'bullmq');
      assert.equal(processed.attributes['messaging.operation.type'], 'process');
      assert.equal(processed.attributes['messaging.message.id'], jobId);
      assert.equal(processed.attributes['filevora.job.type'], 'preset');
      assert.equal(processed.attributes['filevora.job.attempt'], 1);
      assert.equal(processed.attributes['filevora.file.kind'], 'image');
      assert.equal(processed.attributes['filevora.outcome'], 'succeeded');
      assert.equal(processed.status.code, SpanStatusCode.UNSET);
      assert.equal(
        JSON.stringify(spans().map((span) => span.attributes)).includes(
          'secret-name',
        ),
        false,
      );
    } finally {
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'no global propagator: the fallback traceparent still carries the link (explicit tracerProvider)',
  { skip: !hasRedis && 'needs REDIS_URL', timeout: 60_000 },
  async () => {
    trace.disable();
    propagation.disable();
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-queue-np-'));
    const telemetry = { tracerProvider: tracing.provider };
    const stack = await workerStack(dir, { telemetry });
    const files = stack.files;
    try {
      const file = await uploadBytes(
        files,
        samplePng(),
        'image/png',
        'dot.png',
      );
      const jobId = `preset_${file.id}`;
      const queued = await queuedData(files, jobId);
      assert.deepEqual(Object.keys(queued?.data.telemetry?.carrier ?? {}), [
        'traceparent',
      ]);
      assert.match(
        String(queued?.data.telemetry?.carrier?.traceparent),
        TRACEPARENT,
      );
      await runOne(files, { telemetry });
      const enqueue = one('filevora.job.enqueue', jobId);
      const processed = one('filevora.job.process', jobId);
      assert.equal(
        processed.links[0]?.context.spanId,
        enqueue.spanContext().spanId,
      );
      assert.deepEqual(linkTypes(processed), ['enqueue']);
    } finally {
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
      useGlobals();
    }
  },
);

test(
  'a failed job (missing FFmpeg) is an ERROR span with the code; its retry links to it',
  {
    skip: (!hasRedis && 'needs REDIS_URL') || (!hasFfmpeg && 'needs ffmpeg'),
    timeout: 90_000,
  },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-queue-fail-'));
    const missing = path.join(dir, 'nonexistent', 'ffmpeg');
    const stack = await workerStack(dir, {
      processing: { ffmpegPath: missing, ffprobePath: missing },
      upload: { chunkBytes: 256 * 1024 },
    });
    const files = stack.files;
    const redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: null });
    try {
      const file = await uploadBytes(
        files,
        await sampleMp4(),
        'video/mp4',
        'clip.mp4',
      );
      const jobId = `preset_${file.id}`;
      await runOne(files);
      const failedJob = await files.getJob(jobId, ctx);
      assert.equal(failedJob.state, 'failed');
      assert.equal(failedJob.errorCode, 'FFMPEG_NOT_FOUND');

      // FFMPEG_NOT_FOUND is not retryable: one attempt, one span.
      const failed = one('filevora.job.process', jobId);
      assert.equal(failed.status.code, SpanStatusCode.ERROR);
      assert.equal(failed.attributes['error.type'], 'FFMPEG_NOT_FOUND');
      assert.equal(
        failed.attributes['filevora.error.code'],
        'FFMPEG_NOT_FOUND',
      );
      assert.equal(failed.attributes['filevora.outcome'], 'failed');
      assert.equal(failed.attributes['filevora.job.terminal'], true);
      assert.equal(failed.attributes['filevora.job.attempt'], 1);
      assert.equal(failed.attributes['filevora.file.kind'], 'video');
      const exception = failed.events.find(
        (event) => event.name === 'exception',
      );
      assert.equal(
        exception?.attributes?.['exception.message'],
        ERROR_CATALOG.FFMPEG_NOT_FOUND.message,
      );
      const exported = JSON.stringify(
        spans().map((span) => ({
          attributes: span.attributes,
          events: span.events.map((event) => event.attributes),
        })),
      );
      assert.equal(exported.includes('nonexistent'), false);
      assert.equal(exported.includes(dir), false);

      // The failed attempt's traceparent is kept for the retry link.
      const keys = await redis.keys(`filevora:otel:job:*:${jobId}`);
      assert.equal(keys.length, 1);
      const stored = await redis.get(keys[0] as string);
      assert.equal(
        stored,
        `00-${failed.spanContext().traceId}-${failed.spanContext().spanId}-01`,
      );
      const ttl = await redis.ttl(keys[0] as string);
      assert.ok(ttl > 0, `ttl ${ttl}`);
      assert.ok(ttl <= files.config.jobs.failedRetentionDays * 86_400);

      tracing.reset();
      const retried = await files.retryJob(jobId, ctx);
      assert.equal(retried.retryOf, jobId);
      const queued = await queuedData(files, retried.id);
      assert.deepEqual(queued?.data.telemetry?.links, [
        { traceparent: stored, 'filevora.link.type': 'retry_of' },
      ]);
      const retrySpan = named('filevora.jobs.retry')[0] as ReadableSpan;
      const enqueue = one('filevora.job.enqueue', retried.id);
      assert.equal(
        enqueue.parentSpanContext?.spanId,
        retrySpan.spanContext().spanId,
      );
      await runOne(files);
      const again = one('filevora.job.process', retried.id);
      assert.deepEqual(linkTypes(again).sort(), ['enqueue', 'retry_of']);
      const retryLink = again.links.find(
        (link) => link.attributes?.['filevora.link.type'] === 'retry_of',
      );
      assert.equal(retryLink?.context.spanId, failed.spanContext().spanId);
      assert.equal(retryLink?.context.traceId, failed.spanContext().traceId);
      const enqueueLink = again.links.find(
        (link) => link.attributes?.['filevora.link.type'] === 'enqueue',
      );
      assert.equal(enqueueLink?.context.spanId, enqueue.spanContext().spanId);
    } finally {
      redis.disconnect();
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('sync mode: the job span is a child of upload.complete, with no enqueue span', async () => {
  const harness = await createTestFiles();
  try {
    const file = await uploadBytes(
      harness.files,
      samplePng(),
      'image/png',
      'dot.png',
    );
    const complete = named('filevora.upload.complete')[0] as ReadableSpan;
    const processed = named('filevora.job.process');
    assert.equal(processed.length, 1);
    const job = processed[0] as ReadableSpan;
    assert.equal(job.kind, SpanKind.CONSUMER);
    assert.equal(job.parentSpanContext?.spanId, complete.spanContext().spanId);
    assert.equal(job.spanContext().traceId, complete.spanContext().traceId);
    assert.equal(job.links.length, 0);
    assert.equal(job.attributes['messaging.system'], undefined);
    assert.equal(job.attributes['filevora.file.id'], file.id);
    assert.equal(job.attributes['filevora.outcome'], 'succeeded');
    assert.equal(named('filevora.job.enqueue').length, 0);
  } finally {
    await harness.close();
  }
});

test(
  'a job enqueued without a telemetry field (pre-1.5.0 shape) still runs, unlinked',
  { skip: !hasRedis && 'needs REDIS_URL', timeout: 60_000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-queue-old-'));
    const stack = await workerStack(dir);
    const files = stack.files;
    try {
      const queue = await processingQueue(
        TEST_REDIS_URL,
        processingQueueName('test', queueScope(files.config)),
      );
      const jobId = 'job_old_shape_1';
      await queue.add(
        'webhook',
        {
          fileId: 'file_old_shape',
          tenantId: principal.tenantId,
          type: 'webhook',
          payload: {},
          schemaVersion: 1,
        },
        { jobId },
      );
      await runOne(files);
      const processed = one('filevora.job.process', jobId);
      assert.equal(processed.links.length, 0);
      assert.equal(processed.parentSpanContext, undefined);
      assert.equal(processed.attributes['filevora.outcome'], 'succeeded');
      assert.equal(processed.status.code, SpanStatusCode.UNSET);
    } finally {
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'a retryable failure: one span per attempt, `retried` then `failed`; the link keeps the last attempt',
  { skip: !hasRedis && 'needs REDIS_URL', timeout: 60_000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-queue-retry-'));
    const server = createServer((_request, response) => {
      response.statusCode = 503;
      response.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    const overrides: FilesOptions = { webhooks: { allowLoopback: true } };
    const stack = await workerStack(dir, overrides);
    const files = stack.files;
    const redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: null });
    try {
      const queue = await processingQueue(
        TEST_REDIS_URL,
        processingQueueName('test', queueScope(files.config)),
      );
      const jobId = `job_webhook_retry_${Date.now().toString(36)}`;
      await queue.add(
        'webhook',
        {
          fileId: 'file_webhook_retry',
          tenantId: principal.tenantId,
          type: 'webhook',
          payload: {
            url: `http://127.0.0.1:${port}/hook`,
            secret: 'whsec-test-only',
            event: 'processing.completed',
            body: '{}',
          },
          schemaVersion: 1,
        },
        { jobId, attempts: 2, backoff: { type: 'fixed', delay: 0 } },
      );
      // Until idle: the retention scheduler's first run is also a job, so
      // a job count would stop early. The retry has no backoff delay.
      await runWorker({
        maxIdleMs: 1500,
        options: { ...workerConfigOptions(files.config), ...overrides },
      });
      const attempts = byJob('filevora.job.process', jobId).sort(
        (a, b) =>
          Number(a.attributes['filevora.job.attempt']) -
          Number(b.attributes['filevora.job.attempt']),
      );
      assert.equal(attempts.length, 2);
      const [first, last] = attempts as [ReadableSpan, ReadableSpan];
      assert.equal(first.attributes['filevora.job.attempt'], 1);
      assert.equal(first.attributes['filevora.outcome'], 'retried');
      assert.equal(first.attributes['filevora.job.terminal'], false);
      assert.equal(first.status.code, SpanStatusCode.ERROR);
      assert.equal(first.attributes['error.type'], 'WEBHOOK_DELIVERY_FAILED');
      assert.equal(last.attributes['filevora.job.attempt'], 2);
      assert.equal(last.attributes['filevora.outcome'], 'failed');
      assert.equal(last.attributes['filevora.job.terminal'], true);
      assert.equal(last.status.code, SpanStatusCode.ERROR);
      // Each attempt is its own trace; neither leaks the target or secret.
      assert.notEqual(first.spanContext().traceId, last.spanContext().traceId);
      const exported = JSON.stringify(
        attempts.map((span) => [span.attributes, span.events]),
      );
      assert.equal(exported.includes(String(port)), false);
      assert.equal(exported.includes('whsec'), false);
      const keys = await redis.keys(`filevora:otel:job:*:${jobId}`);
      assert.equal(keys.length, 1);
      assert.equal(
        await redis.get(keys[0] as string),
        `00-${last.spanContext().traceId}-${last.spanContext().spanId}-01`,
      );
      await redis.del(keys[0] as string);
    } finally {
      redis.disconnect();
      server.close();
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'telemetry disabled: job data keeps the pre-1.5.0 shape and no span is recorded',
  { skip: !hasRedis && 'needs REDIS_URL', timeout: 60_000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-queue-off-'));
    const stack = await workerStack(dir, { telemetry: { enabled: false } });
    const files = stack.files;
    try {
      const file = await uploadBytes(
        files,
        samplePng(),
        'image/png',
        'dot.png',
      );
      const queued = await queuedData(files, `preset_${file.id}`);
      assert.ok(queued);
      assert.deepEqual(Object.keys(queued.data).sort(), [
        'fileId',
        'payload',
        'schemaVersion',
        'tenantId',
        'type',
      ]);
      await runOne(files, { telemetry: { enabled: false } });
      assert.equal(
        (await files.getJob(`preset_${file.id}`, ctx)).state,
        'succeeded',
      );
      assert.deepEqual(
        spans().filter((span) => span.name.startsWith('filevora.')),
        [],
      );
    } finally {
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('retry-link store: an unreachable Redis means no link, never an error or a wait on the job path', async () => {
  const saved = process.env.REDIS_URL;
  // Nothing listens on port 1: connection refused.
  const target = { env: 'test', redisUrl: 'redis://127.0.0.1:1', scope: 'x' };
  try {
    const started = Date.now();
    rememberJobTraceLink(
      target,
      'job_down',
      `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`,
    );
    // Fire-and-forget: returned before any Redis round trip.
    assert.ok(Date.now() - started < 50);
    await flushJobTraceLinks(3000);
    assert.equal(await readJobTraceLink(target, 'job_down'), undefined);
    assert.ok(Date.now() - started < 6000, `took ${Date.now() - started} ms`);
  } finally {
    // The Redis probe records the URL it was given.
    if (saved === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = saved;
  }
});

test(
  'retry-link store: only W3C traceparents are written and read back, with the failed-retention TTL',
  { skip: !hasRedis && 'needs REDIS_URL', timeout: 30_000 },
  async () => {
    const scope = mkdtempSync(path.join(tmpdir(), 'filevora-otel-links-'));
    const target = {
      env: 'test',
      redisUrl: TEST_REDIS_URL,
      scope,
      failedRetentionDays: 2,
    };
    const key = (jobId: string) =>
      `filevora:otel:job:${processingQueueName('test', scope)}:${jobId}`;
    const redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 1 });
    const valid = `00-${'c'.repeat(32)}-${'d'.repeat(16)}-01`;
    try {
      // Not a traceparent: nothing is written.
      for (const bad of [
        '',
        'not-a-traceparent',
        `00-${'0'.repeat(32)}-x-01`,
      ]) {
        await writeJobTraceLink(target, 'job_bad', bad);
      }
      assert.equal(await redis.exists(key('job_bad')), 0);
      assert.equal(await readJobTraceLink(target, 'job_bad'), undefined);

      await writeJobTraceLink(target, 'job_ok', valid);
      assert.equal(await redis.get(key('job_ok')), valid);
      const ttl = await redis.ttl(key('job_ok'));
      assert.ok(ttl > 86_400 && ttl <= 2 * 86_400, `ttl ${ttl}`);
      assert.equal(await readJobTraceLink(target, 'job_ok'), valid);

      // A value that is not a traceparent (written by something else) is no link.
      await redis.set(key('job_foreign'), 'garbage', 'EX', 60);
      assert.equal(await readJobTraceLink(target, 'job_foreign'), undefined);
    } finally {
      await redis.del(key('job_ok'), key('job_foreign'), key('job_bad'));
      redis.disconnect();
      rmSync(scope, { recursive: true, force: true });
    }
  },
);

test('retry-link store: without a Redis URL nothing is read or written', async () => {
  const saved = process.env.REDIS_URL;
  delete process.env.REDIS_URL;
  try {
    const target = { env: 'test', scope: 'no-redis' };
    await writeJobTraceLink(
      target,
      'job_none',
      `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`,
    );
    assert.equal(await readJobTraceLink(target, 'job_none'), undefined);
    // Nothing in flight: returns at once.
    await flushJobTraceLinks(10);
  } finally {
    if (saved !== undefined) process.env.REDIS_URL = saved;
  }
});
