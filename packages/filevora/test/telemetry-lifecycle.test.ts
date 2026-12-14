import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { SpanKind } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { createFilesHandler } from '../dist/http/index.js';
import type { Files } from '../dist/server/index.js';
import { createTestFiles, type TestFiles } from '../dist/testing/index.js';
import { executeProcessingJob } from '../dist/worker/run.js';
import { installContextManager, memoryTracing } from './telemetry-helpers.ts';
import { uploadPng } from './usage-helpers.ts';

/**
 * Step 02c: spans for trash, usage, the jobs API, the event log (long poll
 * and SSE, D13), sweeps, migrations, and the `filevora.event.written` span
 * event (D11). Explicit in-memory tracer provider; long polls, the usage
 * cache, and the SSE wake-ups use Redis on `REDIS_URL`.
 */

const BASE = '/api/files';
const NEEDS_REDIS = !process.env.REDIS_URL;
const tracing = memoryTracing();
const hostTracer = tracing.provider.getTracer('host-app');
let restoreContext: () => void;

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
/**
 * Filevora spans other than the S3 CLIENT spans (step 04): those are children
 * of whatever operation touched storage, so they are asserted separately.
 */
const filevoraNames = () =>
  spans()
    .map((span) => span.name)
    .filter(
      (name) =>
        name.startsWith('filevora.') && !name.startsWith('filevora.storage.'),
    );

function only(name: string): ReadableSpan {
  const found = named(name);
  assert.equal(found.length, 1, `exactly one ${name}, got ${found.length}`);
  return found[0] as ReadableSpan;
}

function durationMs(span: ReadableSpan): number {
  return span.duration[0] * 1000 + span.duration[1] / 1e6;
}

function newPrincipal() {
  return { id: 'user-tel', tenantId: `tenant-tel-${randomUUID().slice(0, 8)}` };
}

async function harness(
  telemetry: { recordIds?: boolean } = {},
  extra: Record<string, unknown> = {},
): Promise<TestFiles> {
  return createTestFiles({
    telemetry: { tracerProvider: tracing.provider, ...telemetry },
    ...extra,
  });
}

function handlerFor(files: Files, principal: { id: string; tenantId: string }) {
  return createFilesHandler({
    files,
    authenticate: async () => principal,
    authorize: async () => true,
    policy: async () => ({}),
    basePath: BASE,
  });
}

/** Run the handler inside a host SERVER span, as an http instrumentation would. */
async function hostRequest(
  handler: (request: Request) => Promise<Response>,
  method: string,
  pathname: string,
  init: RequestInit = {},
): Promise<Response> {
  return hostTracer.startActiveSpan(
    `${method} host`,
    { kind: SpanKind.SERVER },
    async (span) => {
      try {
        const response = await handler(
          new Request(`http://app.test${BASE}${pathname}`, { method, ...init }),
        );
        // Long polls answer only after the wait: read the body inside the span.
        if (!response.headers.get('content-type')?.includes('event-stream')) {
          const body = await response.text();
          return new Response(body, {
            status: response.status,
            headers: response.headers,
          });
        }
        return response;
      } finally {
        span.end();
      }
    },
  );
}

type SqlRun = { run: (s: string, p?: unknown[]) => Promise<void> };
const dbOf = (files: Files) =>
  (files as unknown as { db: () => Promise<SqlRun> }).db();

test('trash, restore, purge, and empty trash: one operation span per call', async () => {
  const h = await harness();
  try {
    const ctx = { principal: h.principal };
    const file = await uploadPng(h.files, h.principal);
    const other = await uploadPng(h.files, h.principal);
    tracing.reset();

    await h.files.trash(file.id, ctx);
    const trashSpan = only('filevora.file.trash');
    assert.equal(trashSpan.attributes['filevora.operation'], 'file.trash');
    assert.equal(trashSpan.attributes['filevora.file.id'], file.id);
    await h.files.restore(file.id, ctx);
    assert.equal(
      only('filevora.file.restore').attributes['filevora.file.id'],
      file.id,
    );
    tracing.reset();
    await h.files.trash(file.id, ctx);
    await h.files.purge(file.id, ctx);
    only('filevora.file.trash');
    assert.equal(
      only('filevora.file.purge').attributes['filevora.file.id'],
      file.id,
    );

    await h.files.trash(other.id, ctx);
    tracing.reset();
    const report = await h.files.emptyTrash(ctx);
    assert.equal(report.filesPurged, 1);
    const empty = only('filevora.trash.empty');
    assert.equal(empty.attributes['filevora.count'], 1);
    // The purge inside empty trash is part of the operation, not a new one.
    assert.deepEqual(filevoraNames(), ['filevora.trash.empty']);
    // Its object deletes are storage CLIENT children of that one span.
    const storage = spans().filter((span) =>
      span.name.startsWith('filevora.storage.'),
    );
    assert.ok(storage.length > 0);
    for (const span of storage) {
      assert.equal(
        span.parentSpanContext?.spanId,
        empty.spanContext().spanId,
        span.name,
      );
    }

    // Batches: one span for the batch, with the id count.
    const a = await uploadPng(h.files, h.principal);
    const b = await uploadPng(h.files, h.principal);
    tracing.reset();
    await h.files.trashMany([a.id, b.id], ctx);
    await h.files.restoreMany([a.id, b.id], ctx);
    assert.equal(only('filevora.file.trash').attributes['filevora.count'], 2);
    assert.equal(only('filevora.file.restore').attributes['filevora.count'], 2);

    // delete with trash disabled purges: one file.delete span.
    tracing.reset();
    await h.files.delete(a.id, ctx);
    assert.deepEqual(filevoraNames(), ['filevora.file.delete']);
  } finally {
    await h.close();
  }
});

test('trash records filevora.event.written on its span; recordIds gates the event id', async () => {
  for (const recordIds of [true, false]) {
    const h = await harness({ recordIds });
    try {
      const file = await uploadPng(h.files, h.principal);
      tracing.reset();
      await h.files.trash(file.id, { principal: h.principal });
      const span = only('filevora.file.trash');
      const written = span.events.filter(
        (event) => event.name === 'filevora.event.written',
      );
      // The public event and the audit row are both event-log writes.
      assert.deepEqual(
        written
          .map((event) => event.attributes?.['filevora.event.type'])
          .sort(),
        ['audit.file.trash', 'file.trashed'],
      );
      const attrs =
        written.find(
          (event) =>
            event.attributes?.['filevora.event.type'] === 'file.trashed',
        )?.attributes ?? {};
      const events = await h.files.listEvents(
        { principal: h.principal },
        { types: ['file.trashed'] },
      );
      if (recordIds) {
        assert.equal(attrs['filevora.event.id'], events.events[0]!.id);
      } else {
        assert.equal(attrs['filevora.event.id'], undefined);
      }
      // Never the payload.
      assert.deepEqual(Object.keys(attrs).sort(), [
        ...(recordIds ? ['filevora.event.id'] : []),
        'filevora.event.type',
      ]);
    } finally {
      await h.close();
    }
  }
});

test(
  'getUsage: usage.read, compute on a miss, cache_hit on the second call',
  {
    skip: NEEDS_REDIS,
  },
  async () => {
    const h = await harness({}, { usage: { cacheTtlSeconds: 60 } });
    try {
      const principal = newPrincipal();
      await uploadPng(h.files, principal);
      tracing.reset();
      await h.files.getUsage({ principal });
      const first = only('filevora.usage.read');
      assert.equal(first.attributes['filevora.usage.cache_hit'], false);
      const compute = only('filevora.usage.compute');
      assert.equal(
        compute.parentSpanContext?.spanId,
        first.spanContext().spanId,
      );
      tracing.reset();
      const cached = await h.files.getUsage({ principal });
      assert.equal(cached.cached, true);
      assert.equal(
        only('filevora.usage.read').attributes['filevora.usage.cache_hit'],
        true,
      );
      assert.equal(named('filevora.usage.compute').length, 0);
      tracing.reset();
      await h.files.getUsage({ principal }, { fresh: true });
      assert.equal(
        only('filevora.usage.read').attributes['filevora.usage.cache_hit'],
        undefined,
      );
    } finally {
      await h.close();
    }
  },
);

test('jobs API through HTTP: list, get, retry, and cancel spans', async () => {
  const h = await harness();
  try {
    const principal = h.principal;
    const handler = handlerFor(h.files, principal);
    const file = await uploadPng(h.files, principal, { preset: 'thumbnail' });
    tracing.reset();

    const listed = await hostRequest(handler, 'GET', '/jobs');
    assert.equal(listed.status, 200);
    const page = (await listed.json()) as { items: Array<{ id: string }> };
    assert.ok(page.items.length >= 1);
    const list = only('filevora.jobs.read');
    assert.equal(list.attributes['filevora.route'], 'list-jobs');
    assert.equal(list.attributes['filevora.count'], page.items.length);

    tracing.reset();
    const jobId = page.items[0]!.id;
    assert.equal(
      (await hostRequest(handler, 'GET', `/jobs/${jobId}`)).status,
      200,
    );
    const got = only('filevora.jobs.read');
    assert.equal(got.attributes['filevora.route'], 'get-job');
    assert.equal(got.attributes['filevora.job.id'], jobId);

    const sql = await dbOf(h.files);
    const failedAt = new Date().toISOString();
    await sql.run(
      `INSERT INTO filevora_jobs
        (id, tenant_id, file_id, type, state, attempts, max_attempts,
         queued_at, finished_at, updated_at, requested_by, descriptor_json)
       VALUES (?, ?, ?, 'preset', 'failed', 1, 3, ?, ?, ?, 'system', ?)`,
      [
        'job_tel_failed',
        principal.tenantId,
        file.id,
        failedAt,
        failedAt,
        failedAt,
        JSON.stringify({ type: 'preset', schemaVersion: 1, onlyFailed: true }),
      ],
    );
    tracing.reset();
    const retried = await hostRequest(
      handler,
      'POST',
      '/jobs/job_tel_failed/retry',
    );
    assert.equal(retried.status, 200);
    const retriedJob = (await retried.json()) as { id: string };
    const retry = only('filevora.jobs.retry');
    assert.equal(retry.attributes['filevora.job.id'], retriedJob.id);
    assert.equal(retry.attributes['filevora.file.id'], file.id);
    assert.ok(
      retry.events.some(
        (event) =>
          event.name === 'filevora.event.written' &&
          event.attributes?.['filevora.event.type'] === 'job.retried',
      ),
    );

    tracing.reset();
    const cancelled = await hostRequest(
      handler,
      'POST',
      `/jobs/${retriedJob.id}/cancel`,
    );
    assert.equal(cancelled.status, 200);
    const cancel = only('filevora.jobs.cancel');
    assert.equal(cancel.attributes['filevora.job.id'], retriedJob.id);
    // The read inside cancel reuses the operation span.
    assert.deepEqual(filevoraNames(), ['filevora.jobs.cancel']);
  } finally {
    await h.close();
  }
});

test(
  'long poll: the events.read span ends before the wait, which records nothing',
  {
    skip: NEEDS_REDIS,
  },
  async () => {
    const h = await harness();
    try {
      const principal = newPrincipal();
      const handler = handlerFor(h.files, principal);
      // Open the database first: its startup migration has its own span.
      await h.files.listEvents({ principal });
      tracing.reset();
      const started = Date.now();
      const response = await hostRequest(handler, 'GET', '/events?wait=2');
      const elapsed = Date.now() - started;
      assert.equal(response.status, 200);
      assert.equal(
        ((await response.json()) as { events: unknown[] }).events.length,
        0,
      );
      assert.ok(elapsed >= 1500, `the request waited (${elapsed} ms)`);
      const read = only('filevora.events.read');
      assert.equal(read.attributes['filevora.events.long_poll'], true);
      assert.equal(read.attributes['filevora.events.wait_ms'], 2000);
      assert.equal(read.attributes['filevora.events.count'], 0);
      assert.ok(durationMs(read) < 500, `short span (${durationMs(read)} ms)`);
      // No other Filevora span: not the wait, not the empty re-queries.
      assert.deepEqual(filevoraNames(), ['filevora.events.read']);
      const host = spans().find((span) => span.name === 'GET host');
      assert.equal(host?.attributes['http.route'], `${BASE}/events`);
      assert.equal(read.parentSpanContext?.spanId, host?.spanContext().spanId);
    } finally {
      await h.close();
    }
  },
);

test(
  'long poll woken by an event: a short sibling re-query span with the count',
  {
    skip: NEEDS_REDIS,
  },
  async () => {
    const h = await harness();
    try {
      const principal = newPrincipal();
      const handler = handlerFor(h.files, principal);
      const file = await uploadPng(h.files, principal);
      tracing.reset();
      const pending = hostRequest(
        handler,
        'GET',
        '/events?wait=5&types=file.trashed',
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      await h.files.trash(file.id, { principal });
      const response = await pending;
      const body = (await response.json()) as {
        events: Array<{ type: string }>;
      };
      assert.equal(body.events[0]?.type, 'file.trashed');
      const reads = named('filevora.events.read').sort(
        (a, b) => durationMs(b) - durationMs(a),
      );
      assert.equal(reads.length, 2);
      const initial = reads.find(
        (span) => span.attributes['filevora.events.count'] === 0,
      );
      const requery = reads.find(
        (span) => Number(span.attributes['filevora.events.count']) >= 1,
      );
      assert.ok(initial && requery);
      assert.equal(requery.attributes['filevora.events.long_poll'], true);
      assert.equal(requery.attributes['filevora.operation'], 'events.read');
      assert.ok(
        durationMs(requery) < 500,
        `short re-query (${durationMs(requery)} ms)`,
      );
      assert.equal(
        requery.parentSpanContext?.spanId,
        initial.parentSpanContext?.spanId,
        'siblings under the host span',
      );
    } finally {
      await h.close();
    }
  },
);

test(
  'SSE: one events.stream setup span, no spans from the polling loop',
  {
    skip: NEEDS_REDIS,
  },
  async () => {
    const h = await harness();
    try {
      const principal = newPrincipal();
      const handler = handlerFor(h.files, principal);
      tracing.reset();
      const stop = new AbortController();
      const response = await hostRequest(handler, 'GET', '/events/stream', {
        signal: stop.signal,
      });
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<null>((resolve) =>
            setTimeout(() => resolve(null), Math.max(deadline - Date.now(), 0)),
          ),
        ]);
        if (chunk && chunk.done) break;
      }
      await reader.cancel();
      stop.abort();
      await new Promise((resolve) => setTimeout(resolve, 100));
      const stream = only('filevora.events.stream');
      assert.equal(stream.attributes['filevora.operation'], 'events.read');
      assert.equal(stream.attributes['filevora.route'], 'stream-events');
      assert.ok(
        durationMs(stream) < 1000,
        `setup only (${durationMs(stream)} ms)`,
      );
      assert.equal(named('filevora.events.read').length, 0);
      assert.deepEqual(filevoraNames(), ['filevora.events.stream']);

      // The SDK iterator follows the same rule.
      tracing.reset();
      const watching = new AbortController();
      const iterate = (async () => {
        for await (const event of h.files.watchEvents(
          { principal },
          { intervalMs: 200, signal: watching.signal },
        )) {
          void event;
        }
      })();
      await new Promise((resolve) => setTimeout(resolve, 1200));
      watching.abort();
      await iterate;
      assert.deepEqual(filevoraNames(), ['filevora.events.stream']);
    } finally {
      await h.close();
    }
  },
);

test('watchEvents: a failing first poll shows on the events.stream span (4xx: status unset)', async () => {
  const h = await harness();
  try {
    await h.files.listEvents({ principal: h.principal });
    tracing.reset();
    await assert.rejects(
      async () => {
        for await (const event of h.files.watchEvents(
          { principal: h.principal },
          { after: 'not-a-cursor', intervalMs: 50 },
        )) {
          void event;
        }
      },
      (error: { code?: string }) => error.code === 'LIST_QUERY_INVALID',
    );
    const stream = only('filevora.events.stream');
    assert.equal(stream.attributes['error.type'], 'LIST_QUERY_INVALID');
    assert.equal(stream.status.code, 0, 'a 4xx leaves the status unset');
    assert.deepEqual(filevoraNames(), ['filevora.events.stream']);
  } finally {
    await h.close();
  }
});

test('jobs and reprocess from the SDK: get (404), bulk retry, reprocess, progress snapshot', async () => {
  const h = await harness();
  try {
    const ctx = { principal: h.principal };
    const file = await uploadPng(h.files, h.principal);
    tracing.reset();

    await assert.rejects(h.files.getJob('job_missing', ctx), {
      code: 'NOT_FOUND',
    });
    const missing = only('filevora.jobs.read');
    assert.equal(missing.attributes['error.type'], 'NOT_FOUND');
    assert.equal(missing.status.code, 0);

    tracing.reset();
    const report = await h.files.retryJobs({ state: 'failed' }, ctx, {
      dryRun: true,
    });
    const bulk = only('filevora.jobs.retry.bulk');
    assert.equal(bulk.attributes['filevora.operation'], 'jobs.retry.bulk');
    assert.equal(bulk.attributes['filevora.count'], 0);
    assert.ok(report);

    tracing.reset();
    const job = await h.files.reprocessFile(
      file.id,
      { preset: 'thumbnail' },
      ctx,
    );
    const reprocess = only('filevora.files.reprocess');
    assert.equal(reprocess.attributes['filevora.file.id'], file.id);
    assert.equal(reprocess.attributes['filevora.job.id'], job.id);

    tracing.reset();
    await h.files.processingSnapshot(file.id, ctx);
    const snapshot = only('filevora.job.read');
    assert.equal(snapshot.attributes['filevora.file.id'], file.id);
    assert.deepEqual(filevoraNames(), ['filevora.job.read']);
  } finally {
    await h.close();
  }
});

test('getUsageAll: one usage.read span for every tenant, no cache_hit', async () => {
  const h = await harness();
  try {
    await uploadPng(h.files, h.principal);
    tracing.reset();
    const page = await h.files.getUsageAll({ principal: h.principal });
    const read = only('filevora.usage.read');
    assert.equal(read.attributes['filevora.count'], page.items.length);
    assert.equal(read.attributes['filevora.usage.cache_hit'], undefined);
    assert.equal(named('filevora.usage.read').length, 1);
  } finally {
    await h.close();
  }
});

test('concurrent first calls open the database once: one startup db.migrate span', async () => {
  const h = await harness();
  try {
    tracing.reset();
    const ctx = { principal: newPrincipal() };
    await Promise.all([
      h.files.listJobs(ctx),
      h.files.listJobs(ctx),
      h.files.listEvents(ctx),
    ]);
    assert.equal(named('filevora.db.migrate').length, 1);
  } finally {
    await h.close();
  }
});

test('migrate and purgeExpiredTrash record their internal spans', async () => {
  const h = await harness();
  try {
    const ctx = { principal: h.principal };
    tracing.reset();
    await h.files.migrate();
    only('filevora.db.migrate');

    const file = await uploadPng(h.files, h.principal);
    await h.files.trash(file.id, ctx);
    const sql = await dbOf(h.files);
    await sql.run('UPDATE files SET purge_after = ? WHERE id = ?', [
      new Date(Date.now() - 60_000).toISOString(),
      file.id,
    ]);
    tracing.reset();
    const report = await h.files.purgeExpiredTrash({}, ctx);
    assert.equal(report.filesPurged, 1);
    const purge = only('filevora.trash.purge_expired');
    assert.equal(purge.attributes['filevora.count'], 1);
  } finally {
    await h.close();
  }
});

test('retention sweep: retention.run with the reconcile span as a child', async () => {
  const h = await harness();
  try {
    tracing.reset();
    await h.files.retentionSweep({}, { principal: h.principal });
    const run = only('filevora.retention.run');
    assert.equal(run.attributes['filevora.count'], 0);
    const reconcile = only('filevora.jobs.reconcile');
    assert.equal(reconcile.parentSpanContext?.spanId, run.spanContext().spanId);
    assert.equal(reconcile.attributes['filevora.count'], 0);
  } finally {
    await h.close();
  }
});

test('worker retention job: one filevora.retention.sweep span around the sweep', async () => {
  const h = await harness();
  try {
    const sql = await dbOf(h.files);
    tracing.reset();
    await executeProcessingJob(
      sql as never,
      {
        data: {
          fileId: 'retention',
          tenantId: 'system',
          type: 'retention',
          payload: { dryRun: false },
          schemaVersion: 1,
        },
        opts: {},
      },
      h.files.config,
    );
    const sweep = only('filevora.retention.sweep');
    assert.equal(sweep.attributes['filevora.count'], 0);
    const reconcile = only('filevora.jobs.reconcile');
    assert.equal(
      reconcile.parentSpanContext?.spanId,
      sweep.spanContext().spanId,
    );
  } finally {
    await h.close();
  }
});

test('queued job: malformed trace carriers in job data are skipped, links are capped at 8 entries', async () => {
  const h = await harness();
  const tp = (n: number) =>
    `00-${n.toString(16).padStart(32, 'a')}-${n.toString(16).padStart(16, 'b')}-01`;
  const retry = (n: number) => ({
    traceparent: tp(n),
    'filevora.link.type': 'retry_of',
  });
  try {
    const sql = await dbOf(h.files);
    tracing.reset();
    await executeProcessingJob(
      sql as never,
      {
        data: {
          fileId: 'retention',
          tenantId: 'system',
          type: 'retention',
          payload: { dryRun: true },
          schemaVersion: 1,
          telemetry: {
            carrier: { traceparent: tp(1), tracestate: 'vendor=1' },
            links: [
              null,
              'not-an-object',
              { traceparent: 42, 'filevora.link.type': 'retry_of' },
              { traceparent: tp(2), 'filevora.link.type': 'parent' },
              { traceparent: tp(3) },
              { traceparent: 'garbage', 'filevora.link.type': 'retry_of' },
              retry(4),
              { ...retry(5), tracestate: 7 },
              // Beyond the first 8 entries: ignored.
              retry(6),
              retry(7),
            ],
          },
        } as never,
        opts: {},
        source: 'queue',
      },
      h.files.config,
    );
    const job = only('filevora.job.process');
    assert.equal(job.kind, SpanKind.CONSUMER);
    assert.equal(
      job.parentSpanContext,
      undefined,
      'a queued job is a root span',
    );
    assert.deepEqual(
      job.links.map((link) => [
        link.context.spanId,
        link.attributes?.['filevora.link.type'],
      ]),
      [
        [tp(1).slice(36, 52), 'enqueue'],
        [tp(4).slice(36, 52), 'retry_of'],
        [tp(5).slice(36, 52), 'retry_of'],
      ],
    );
  } finally {
    await h.close();
  }
});
