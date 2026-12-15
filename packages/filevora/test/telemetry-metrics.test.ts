import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { metrics } from '@opentelemetry/api';
import type { CollectionResult } from '@opentelemetry/sdk-metrics';
import type { FilesOptions } from '../dist/config/schema.js';
import { createFilesHandler } from '../dist/http/index.js';
import { openBackend } from '../dist/metadata/backend.js';
import { signDeliveryToken } from '../dist/security/delivery.js';
import type { Files } from '../dist/server/index.js';
import {
  createTestFiles,
  sampleMp4,
  samplePng,
  uploadBytes,
  type TestFiles,
} from '../dist/testing/index.js';
import { TELEMETRY_METRICS } from '../dist/telemetry/catalog.js';
import { runWorker } from '../dist/worker/run.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack } from './local-stack.ts';
import {
  installContextManager,
  memoryMetrics,
  type MemoryMetrics,
} from './telemetry-helpers.ts';

/**
 * Step 05: OpenTelemetry metrics (ADR 0037 D17/D18, master plan 4.2). Each
 * test reads an in-memory meter provider on demand (cumulative points). The
 * catalog check (prompt test 10) runs on every collection.
 */

const BASE = '/api/files';
const ORIGIN = 'http://app.test';
const SECRET = 'filevora-test-signing-secret';
const hasRedis = Boolean(process.env.REDIS_URL);
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
let restoreContext: () => void;

before(() => {
  restoreContext = installContextManager();
});

after(() => {
  restoreContext();
});

interface Point {
  name: string;
  unit: string;
  attributes: Record<string, unknown>;
  /** Counter or gauge value; histogram sum. */
  value: number;
  /** Histogram count (1 for counters and gauges). */
  count: number;
}

const SPECS = new Map(TELEMETRY_METRICS.map((spec) => [spec.name, spec]));
const ID_LIKE = /^(?:file|upl|job|evt|preset)_/;

/** Every point of a collection; asserts names, units, and keys against the catalog. */
function pointsOf(result: CollectionResult): Point[] {
  const points: Point[] = [];
  for (const scope of result.resourceMetrics.scopeMetrics) {
    if (scope.scope.name !== 'filevora') continue;
    for (const metric of scope.metrics) {
      const { name, unit } = metric.descriptor;
      const spec = SPECS.get(name as never);
      assert.ok(spec, `${name} is in TELEMETRY_METRICS`);
      assert.equal(unit, spec.unit, `${name} unit`);
      const allowed = new Set<string>([
        ...spec.attributes,
        'filevora.tenant.id',
      ]);
      for (const point of metric.dataPoints) {
        for (const [key, value] of Object.entries(point.attributes)) {
          assert.ok(allowed.has(key), `${name} carries undeclared ${key}`);
          assert.ok(
            !(typeof value === 'string' && ID_LIKE.test(value)),
            `${name} ${key} looks like an id: ${String(value)}`,
          );
        }
        const raw = point.value as unknown;
        const histogram =
          raw && typeof raw === 'object'
            ? (raw as { sum?: number; count: number })
            : undefined;
        points.push({
          name,
          unit,
          attributes: point.attributes,
          value: histogram ? (histogram.sum ?? 0) : Number(raw),
          count: histogram ? histogram.count : 1,
        });
      }
    }
  }
  return points;
}

async function collect(meters: MemoryMetrics): Promise<Point[]> {
  return pointsOf(await meters.collect());
}

function matching(
  points: Point[],
  name: string,
  attributes: Record<string, unknown> = {},
): Point[] {
  return points.filter(
    (point) =>
      point.name === name &&
      Object.entries(attributes).every(
        ([key, value]) => point.attributes[key] === value,
      ),
  );
}

/** Sum of counter values (or histogram counts) matching the attributes. */
function total(
  points: Point[],
  name: string,
  attributes: Record<string, unknown> = {},
  field: 'value' | 'count' = 'value',
): number {
  return matching(points, name, attributes).reduce(
    (sum, point) => sum + point[field],
    0,
  );
}

function handlerFor(
  files: Files,
  principal: { id: string; tenantId: string },
  policy: () => Promise<Record<string, unknown>> = async () => ({}),
) {
  return createFilesHandler({
    files,
    authenticate: async () => principal,
    authorize: async () => true,
    policy,
    basePath: BASE,
  });
}

function request(
  handler: (request: Request) => Promise<Response>,
  method: string,
  pathname: string,
  init: { body?: string | Uint8Array; headers?: Record<string, string> } = {},
): Promise<Response> {
  return handler(
    new Request(`${ORIGIN}${BASE}${pathname}`, {
      method,
      redirect: 'manual',
      ...init,
    }),
  );
}

const json = (value: unknown) => ({
  body: JSON.stringify(value),
  headers: { 'content-type': 'application/json' },
});

/** Chunked upload of one part through the HTTP routes. */
async function httpUpload(
  handler: (request: Request) => Promise<Response>,
  body: Uint8Array,
  mimeType: string,
): Promise<{ id: string; bytes: number }> {
  const created = await request(
    handler,
    'POST',
    '/uploads',
    json({ filename: 'secret-name.png', mimeType, bytes: body.byteLength }),
  );
  assert.equal(created.status, 201, await created.clone().text());
  const upload = (await created.json()) as { id: string };
  const part = await request(handler, 'PUT', `/uploads/${upload.id}/parts/1`, {
    body,
  });
  assert.equal(part.status, 200);
  const completed = await request(
    handler,
    'POST',
    `/uploads/${upload.id}/complete`,
    json({}),
  );
  assert.equal(completed.status, 200, await completed.clone().text());
  const { file } = (await completed.json()) as {
    file: { id: string; bytes: number };
  };
  return file;
}

async function withMetrics(
  overrides: FilesOptions,
  run: (harness: TestFiles, meters: MemoryMetrics) => Promise<void>,
): Promise<void> {
  const meters = memoryMetrics();
  const harness = await createTestFiles({
    defaults: { allowPublicFiles: true },
    ...overrides,
    telemetry: { meterProvider: meters.provider, ...overrides.telemetry },
  });
  try {
    await run(harness, meters);
  } finally {
    await harness.close();
    await meters.shutdown();
  }
}

test(
  'chunked HTTP image upload: upload, job, step, storage, and event metrics',
  { skip: !hasRedis && 'needs REDIS_URL' },
  async () => {
    await withMetrics({}, async (harness, meters) => {
      const handler = handlerFor(harness.files, harness.principal);
      const png = samplePng();
      const file = await httpUpload(handler, png, 'image/png');
      const points = await collect(meters);

      assert.equal(
        total(points, 'filevora.upload.count', {
          'filevora.upload.mode': 'chunked',
          'filevora.outcome': 'succeeded',
        }),
        1,
      );
      assert.equal(total(points, 'filevora.upload.count'), 1);
      const size = matching(points, 'filevora.upload.size', {
        'filevora.upload.mode': 'chunked',
        'filevora.file.kind': 'image',
      });
      assert.equal(size.length, 1);
      assert.equal(size[0]?.count, 1);
      assert.equal(size[0]?.value, png.byteLength);
      assert.equal(file.bytes, png.byteLength);
      assert.equal(
        total(
          points,
          'filevora.upload.duration',
          { 'filevora.outcome': 'succeeded' },
          'count',
        ),
        1,
      );

      // Sync processing: the preset job ran inline.
      assert.equal(
        total(points, 'filevora.job.count', {
          'filevora.job.type': 'preset',
          'filevora.outcome': 'succeeded',
        }),
        1,
      );
      assert.equal(
        total(
          points,
          'filevora.job.duration',
          { 'filevora.job.type': 'preset', 'filevora.outcome': 'succeeded' },
          'count',
        ),
        1,
      );
      const attempts = matching(points, 'filevora.job.attempts', {
        'filevora.job.type': 'preset',
      });
      assert.equal(attempts[0]?.value, 1);
      // Sync jobs never went through BullMQ: no wait time.
      assert.equal(matching(points, 'filevora.job.wait').length, 0);

      assert.ok(
        total(
          points,
          'filevora.processing.step.duration',
          {
            'filevora.processing.step': 'sharp',
            'filevora.outcome': 'success',
          },
          'count',
        ) >= 1,
      );
      assert.ok(
        total(
          points,
          'filevora.processing.step.duration',
          {
            'filevora.processing.step': 'placeholder',
            'filevora.outcome': 'success',
          },
          'count',
        ) >= 1,
      );
      assert.ok(
        total(
          points,
          'filevora.placeholder.duration',
          { 'filevora.outcome': 'success' },
          'count',
        ) >= 1,
      );
      // S3 calls count as step `s3` and as storage operations.
      const puts = total(
        points,
        'filevora.storage.operation.duration',
        { 'filevora.storage.operation': 'put', 'filevora.outcome': 'success' },
        'count',
      );
      assert.ok(puts >= 2, `storage puts: ${puts}`);
      assert.ok(
        total(
          points,
          'filevora.processing.step.duration',
          { 'filevora.processing.step': 's3' },
          'count',
        ) >= puts,
      );
      assert.ok(
        total(points, 'filevora.events.written', {
          'filevora.event.type': 'upload.complete',
        }) +
          total(points, 'filevora.events.written') >=
          1,
      );
      // Tenant only with `metricTenantAttribute`.
      assert.ok(
        points.every((point) => !('filevora.tenant.id' in point.attributes)),
      );
    });
  },
);

test(
  'upload modes: direct, text, URL import, and failures with their code',
  { skip: !hasRedis && 'needs REDIS_URL', timeout: 60_000 },
  async () => {
    const { createServer } = await import('node:http');
    const png = Buffer.from(samplePng());
    const server = createServer((req, res) => {
      if (req.url === '/dot.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(png);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as { port: number }).port;
    try {
      await withMetrics(
        { remote: { allowPrivate: true, allowedPorts: [port] } },
        async (harness, meters) => {
          const ctx = { principal: harness.principal };
          const handler = handlerFor(harness.files, harness.principal);

          // Direct (presigned PUT); completing it again is not a new upload.
          const direct = await harness.files.createDirectUpload(
            {
              filename: 'd.png',
              mimeType: 'image/png',
              bytes: png.byteLength,
              mode: 'single',
            },
            ctx,
          );
          const put = await fetch(direct.url as string, {
            method: 'PUT',
            headers: direct.headers,
            body: png,
          });
          assert.equal(put.status, 200, await put.text());
          await harness.files.completeDirectUpload(direct.uploadId, {}, ctx);
          await harness.files
            .completeDirectUpload(direct.uploadId, {}, ctx)
            .catch(() => undefined);

          await harness.files.createTextFile(
            { text: 'hello metrics', name: 'n.txt' },
            ctx,
          );

          // A chunked upload whose bytes are not the declared type fails.
          const bogus = new TextEncoder().encode('not an image at all');
          const created = await request(
            handler,
            'POST',
            '/uploads',
            json({
              filename: 'x.png',
              mimeType: 'image/png',
              bytes: bogus.byteLength,
            }),
          );
          const session = (await created.json()) as { id: string };
          await request(handler, 'PUT', `/uploads/${session.id}/parts/1`, {
            body: bogus,
          });
          const rejected = await request(
            handler,
            'POST',
            `/uploads/${session.id}/complete`,
            json({}),
          );
          assert.ok(rejected.status >= 400);
          const { code } = (await rejected.json()) as { code: string };

          await harness.files.createFromUrl(
            { url: `http://127.0.0.1:${port}/dot.png` },
            ctx,
          );
          await harness.files.createFromUrl(
            { url: `http://127.0.0.1:${port}/missing.png` },
            ctx,
          );
          let points: Point[] = [];
          const started = Date.now();
          while (Date.now() - started < 10_000) {
            points = await collect(meters);
            const url = total(points, 'filevora.upload.count', {
              'filevora.upload.mode': 'url',
            });
            if (url >= 2) break;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          const uploads = (attrs: Record<string, unknown>) =>
            total(points, 'filevora.upload.count', attrs);
          assert.equal(
            uploads({
              'filevora.upload.mode': 'direct',
              'filevora.outcome': 'succeeded',
            }),
            1,
          );
          assert.equal(uploads({ 'filevora.upload.mode': 'direct' }), 1);
          assert.equal(
            uploads({
              'filevora.upload.mode': 'text',
              'filevora.outcome': 'succeeded',
            }),
            1,
          );
          assert.equal(
            uploads({
              'filevora.upload.mode': 'chunked',
              'filevora.outcome': 'failed',
              'filevora.error.code': code,
            }),
            1,
          );
          assert.equal(
            uploads({
              'filevora.upload.mode': 'url',
              'filevora.outcome': 'succeeded',
            }),
            1,
          );
          const urlFailed = matching(points, 'filevora.upload.count', {
            'filevora.upload.mode': 'url',
            'filevora.outcome': 'failed',
          });
          assert.equal(urlFailed.length, 1, JSON.stringify(points));
          assert.match(
            String(urlFailed[0]?.attributes['filevora.error.code']),
            /^[A-Z_]+$/,
          );
          // Size only on success; duration for every counted completion.
          assert.equal(
            total(points, 'filevora.upload.size', {}, 'count'),
            uploads({ 'filevora.outcome': 'succeeded' }),
          );
          assert.equal(
            total(points, 'filevora.upload.size', {
              'filevora.upload.mode': 'text',
              'filevora.file.kind': 'text',
            }),
            Buffer.byteLength('hello metrics', 'utf8'),
          );
          assert.equal(
            total(points, 'filevora.upload.duration', {}, 'count'),
            total(points, 'filevora.upload.count'),
          );
        },
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

test(
  'metricTenantAttribute adds the tenant id to metric points',
  { skip: !hasRedis && 'needs REDIS_URL' },
  async () => {
    await withMetrics(
      { telemetry: { metricTenantAttribute: true } },
      async (harness, meters) => {
        await uploadBytes(harness, samplePng(), 'a.png', 'image/png');
        const points = await collect(meters);
        const uploads = matching(points, 'filevora.upload.count');
        assert.equal(uploads.length, 1);
        assert.equal(
          uploads[0]?.attributes['filevora.tenant.id'],
          harness.principal.tenantId,
        );
      },
    );
  },
);

test(
  'prompt test 5 (metrics): missing FFmpeg counts a failed job with its code',
  { skip: (!hasRedis && 'needs REDIS_URL') || (!hasFfmpeg && 'needs ffmpeg') },
  async () => {
    const mp4 = await sampleMp4();
    await withMetrics(
      {
        processing: {
          mode: 'sync',
          ffmpegPath: '/nonexistent/filevora-ffmpeg',
          ffprobePath: '/nonexistent/filevora-ffprobe',
        },
      },
      async (harness, meters) => {
        await uploadBytes(harness, mp4, 'clip.mp4', 'video/mp4').catch(
          () => undefined,
        );
        const points = await collect(meters);
        assert.ok(
          total(points, 'filevora.job.count', {
            'filevora.outcome': 'failed',
            'filevora.error.code': 'FFMPEG_NOT_FOUND',
          }) >= 1,
          JSON.stringify(matching(points, 'filevora.job.count')),
        );
        assert.ok(
          total(
            points,
            'filevora.job.attempts',
            { 'filevora.job.type': 'preset' },
            'count',
          ) >= 1,
        );
      },
    );
  },
);

test(
  'quota: a policy rejection is counted and the HTTP error body is unchanged',
  { skip: !hasRedis && 'needs REDIS_URL' },
  async () => {
    const png = samplePng();
    const reject = async (files: Files, principal: TestFiles['principal']) => {
      const handler = handlerFor(files, principal, async () => ({
        tenantQuotaBytes: 1,
      }));
      const response = await request(
        handler,
        'POST',
        '/uploads',
        json({
          filename: 'q.png',
          mimeType: 'image/png',
          bytes: png.byteLength,
        }),
      );
      const body = (await response.json()) as Record<string, unknown>;
      delete body.requestId;
      return { status: response.status, body };
    };
    let measured: Awaited<ReturnType<typeof reject>> | undefined;
    await withMetrics({}, async (harness, meters) => {
      measured = await reject(harness.files, harness.principal);
      const points = await collect(meters);
      assert.equal(
        total(points, 'filevora.quota.rejections', {
          'filevora.quota.source': 'policy',
          'filevora.upload.mode': 'chunked',
        }),
        1,
      );
      assert.equal(total(points, 'filevora.quota.rejections'), 1);
    });
    const plain = await createTestFiles({ telemetry: { enabled: false } });
    try {
      const baseline = await reject(plain.files, plain.principal);
      assert.deepEqual(measured, baseline);
      assert.equal(baseline.status, 429);
      assert.equal(baseline.body.code, 'QUOTA_EXCEEDED');
    } finally {
      await plain.close();
    }
  },
);

test(
  'delivery: counts and proxied bytes per kind; an expired token is 4xx',
  { skip: !hasRedis && 'needs REDIS_URL' },
  async () => {
    await withMetrics({}, async (harness, meters) => {
      const ctx = { principal: harness.principal };
      const handler = handlerFor(harness.files, harness.principal);
      const png = await uploadBytes(harness, samplePng(), 'p.png', 'image/png');
      await meters.collect();
      const before = await collect(meters);
      const base = (kind: string) =>
        total(before, 'filevora.delivery.count', {
          'filevora.delivery.kind': kind,
        });
      assert.equal(base('content'), 0);

      const pathOf = (url: string) => url.slice(`${ORIGIN}${BASE}`.length);
      const signed = await harness.files.signUrl(
        png.id,
        { baseUrl: `${ORIGIN}${BASE}` },
        ctx,
      );
      const content = await request(handler, 'GET', pathOf(signed.url));
      assert.equal(content.status, 200);
      await content.arrayBuffer();
      const proxy = await harness.files.signProxyUrl(
        png.id,
        { baseUrl: `${ORIGIN}${BASE}` },
        ctx,
      );
      const proxied = await request(handler, 'GET', pathOf(proxy.url), {
        headers: { range: 'bytes=0-9' },
      });
      assert.equal(proxied.status, 206);
      await proxied.arrayBuffer();
      await harness.files.setVisibility(png.id, 'public', ctx);
      const publicResponse = await request(
        handler,
        'GET',
        `/public/${png.id}/_original`,
      );
      assert.equal(publicResponse.status, 200);
      await publicResponse.arrayBuffer();
      const expired = signDeliveryToken(SECRET, {
        fileId: png.id,
        version: 'original',
        exp: Math.floor(Date.now() / 1000) - 60,
        salt: '',
      });
      const denied = await request(handler, 'GET', `/content/${expired}`);
      assert.equal(denied.status, 403);
      await denied.arrayBuffer();

      const points = await collect(meters);
      const count = (kind: string, status: string) =>
        total(points, 'filevora.delivery.count', {
          'filevora.delivery.kind': kind,
          'filevora.status_class': status,
        });
      assert.equal(count('content', '2xx'), 1);
      assert.equal(count('proxy', '2xx'), 1);
      assert.equal(count('public', '2xx'), 1);
      assert.equal(count('content', '4xx'), 1);
      assert.equal(total(points, 'filevora.delivery.count'), 4);
      const bytes = (kind: string) =>
        total(points, 'filevora.delivery.bytes', {
          'filevora.delivery.kind': kind,
        });
      assert.equal(bytes('content'), png.bytes);
      assert.equal(bytes('proxy'), 10);
      assert.equal(bytes('public'), png.bytes);

      // Direct SDK reads are not HTTP requests and do not count.
      const opened = await harness.files.openOriginal(
        new URL(signed.url).pathname.split('/').at(-1) as string,
      );
      if (!(opened.body instanceof Uint8Array)) await opened.body.cancel();
      const again = await collect(meters);
      assert.equal(total(again, 'filevora.delivery.count'), 4);
    });
  },
);

test(
  'trash, restore, purge, empty, and expired purge are counted with their reason',
  { skip: !hasRedis && 'needs REDIS_URL' },
  async () => {
    await withMetrics({}, async (harness, meters) => {
      const ctx = { principal: harness.principal };
      const upload = () =>
        uploadBytes(harness, samplePng(), 't.png', 'image/png');
      const one = await upload();
      await harness.files.trash(one.id, ctx);
      // Trashing again is a no-op: not counted twice.
      await harness.files.trash(one.id, ctx);
      await harness.files.restore(one.id, ctx);
      await harness.files.trash(one.id, ctx);
      await harness.files.purge(one.id, ctx);

      const two = await upload();
      const three = await upload();
      await harness.files.trashMany([two.id, three.id], ctx);
      await harness.files.emptyTrash(ctx);

      const four = await upload();
      await harness.files.trash(four.id, ctx);
      const sql = await openBackend(harness.files.config);
      try {
        await sql.run('UPDATE files SET purge_after = ? WHERE id = ?', [
          new Date(Date.now() - 60_000).toISOString(),
          four.id,
        ]);
      } finally {
        await sql.close();
      }
      const report = await harness.files.purgeExpiredTrash({}, ctx);
      assert.equal(report.filesPurged, 1);

      const points = await collect(meters);
      const ops = (operation: string, reason: string) =>
        total(points, 'filevora.trash.operations', {
          'filevora.trash.operation': operation,
          'filevora.trash.reason': reason,
        });
      assert.equal(ops('trash', 'user'), 5);
      assert.equal(ops('restore', 'user'), 1);
      assert.equal(ops('purge', 'user'), 1);
      assert.equal(ops('empty', 'user'), 2);
      assert.equal(ops('purge', 'expired'), 1);
      assert.ok(
        total(points, 'filevora.events.written', {
          'filevora.event.type': 'file.trashed',
        }) >= 4,
      );
    });
  },
);

test(
  'queue depth: observed by the in-process worker only, removed when it stops',
  { skip: !hasRedis && 'needs REDIS_URL', timeout: 60_000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-metrics-'));
    const meters = memoryMetrics();
    metrics.setGlobalMeterProvider(meters.provider);
    const stack = await startLocalStack(dir, {
      queue: { leaseSeconds: 2, maxAttempts: 3 },
      processing: { mode: 'worker', spawn: 'never' },
    });
    try {
      const files = stack.files;
      // The HTTP side never observes the queue.
      await uploadPngWith(files);
      const before = await collect(meters);
      assert.equal(matching(before, 'filevora.queue.depth').length, 0);

      const worker = runWorker({
        maxIdleMs: 2500,
        options: workerConfigOptions(files.config),
      });
      let depth: Point[] = [];
      const started = Date.now();
      while (Date.now() - started < 10_000) {
        depth = matching(await collect(meters), 'filevora.queue.depth');
        if (depth.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.deepEqual(
        depth.map((point) => point.attributes['filevora.queue.state']).sort(),
        ['active', 'delayed', 'failed', 'waiting'],
      );
      // The uploaded preset job and the retention scheduler's run are in
      // the queue (waiting, active, or delayed) when the worker starts.
      assert.ok(
        total(depth, 'filevora.queue.depth', {
          'filevora.queue.state': 'waiting',
        }) +
          total(depth, 'filevora.queue.depth', {
            'filevora.queue.state': 'active',
          }) +
          total(depth, 'filevora.queue.depth', {
            'filevora.queue.state': 'delayed',
          }) >=
          1,
        JSON.stringify(depth),
      );
      await worker;
      const points = await collect(meters);
      // The queued preset job: wait time from BullMQ's enqueue timestamp.
      assert.ok(
        total(
          points,
          'filevora.job.wait',
          { 'filevora.job.type': 'preset' },
          'count',
        ) >= 1,
      );
      assert.ok(
        total(points, 'filevora.job.count', {
          'filevora.job.type': 'preset',
          'filevora.outcome': 'succeeded',
        }) >= 1,
      );
      // Stopped: the callback is gone, so later collections observe nothing new.
      const afterStop = matching(await collect(meters), 'filevora.queue.depth');
      const later = matching(await collect(meters), 'filevora.queue.depth');
      assert.deepEqual(
        later.map((point) => point.value),
        afterStop.map((point) => point.value),
      );
    } finally {
      await stack.files.close();
      await stack.closeEmulator();
      metrics.disable();
      await meters.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'reconciliation counts a job missing from BullMQ as lost with its type',
  { skip: !hasRedis && 'needs REDIS_URL' },
  async () => {
    const { reconcileJobsAndEvents } =
      await import('../dist/jobs/reconcile.js');
    await withMetrics({}, async (harness, meters) => {
      const file = await uploadBytes(
        harness,
        samplePng(),
        'l.png',
        'image/png',
      );
      const sql = await (
        harness.files as unknown as {
          db: () => Promise<{
            run: (s: string, p?: unknown[]) => Promise<unknown>;
          }>;
        }
      ).db();
      const now = new Date().toISOString();
      await sql.run(
        `INSERT INTO filevora_jobs
          (id, tenant_id, file_id, type, state, attempts, max_attempts,
           queued_at, updated_at, requested_by, descriptor_json)
         VALUES (?, ?, ?, 'preset', 'queued', 0, 3, ?, ?, 'system', ?)`,
        [
          'job_metrics_lost',
          harness.principal.tenantId,
          file.id,
          now,
          now,
          JSON.stringify({ type: 'preset', schemaVersion: 1 }),
        ],
      );
      const report = await reconcileJobsAndEvents({
        sql: sql as never,
        config: harness.files.config,
      });
      assert.ok(report.markedLost >= 1);
      const points = await collect(meters);
      assert.equal(
        total(points, 'filevora.job.count', {
          'filevora.job.type': 'preset',
          'filevora.outcome': 'lost',
          'filevora.error.code': 'NOT_FOUND',
        }),
        report.markedLost,
      );
    });
  },
);

async function uploadPngWith(files: Files): Promise<void> {
  const principal = { id: 'user-metrics', tenantId: 'tenant-metrics' };
  const png = samplePng();
  const session = await files.createUpload(
    { filename: 'q.png', mimeType: 'image/png', bytes: png.byteLength },
    { principal },
  );
  await files.writePart(session.id, 1, png, { principal });
  await files.completeUpload(session.id, {}, { principal });
}

test(
  'late registration: a global meter provider registered after createFiles is used',
  { skip: !hasRedis && 'needs REDIS_URL' },
  async () => {
    metrics.disable();
    const harness = await createTestFiles({});
    const meters = memoryMetrics();
    try {
      await uploadBytes(harness, samplePng(), 'a.png', 'image/png');
      metrics.setGlobalMeterProvider(meters.provider);
      await uploadBytes(harness, samplePng(), 'b.png', 'image/png');
      const points = await collect(meters);
      assert.equal(
        total(points, 'filevora.upload.count', {
          'filevora.outcome': 'succeeded',
        }),
        1,
      );
    } finally {
      metrics.disable();
      await harness.close();
      await meters.shutdown();
    }
  },
);

test(
  'webhook deliveries: outcome and status class; a blocked target fails without a class',
  { skip: !hasRedis && 'needs REDIS_URL' },
  async () => {
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => {
      res.writeHead(req.url === '/fail' ? 503 : 204);
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as { port: number }).port;
    const { postWebhook } = await import('../dist/webhooks/deliver.js');
    try {
      await withMetrics(
        {
          webhooks: { allowLoopback: true },
        },
        async (harness, meters) => {
          const send = (url: string) =>
            postWebhook({
              url,
              secret: 'whsec',
              event: 'processing.completed',
              body: '{}',
              config: harness.files.config,
            }).catch(() => undefined);
          await send(`http://127.0.0.1:${port}/ok`);
          await send(`http://127.0.0.1:${port}/fail`);
          await send('http://169.254.169.254/blocked');
          const points = await collect(meters);
          const count = (attrs: Record<string, unknown>) =>
            total(points, 'filevora.webhook.delivery.count', attrs);
          assert.equal(
            count({
              'filevora.outcome': 'succeeded',
              'filevora.status_class': '2xx',
            }),
            1,
          );
          assert.equal(
            count({
              'filevora.outcome': 'failed',
              'filevora.status_class': '5xx',
            }),
            1,
          );
          assert.equal(count({ 'filevora.outcome': 'failed' }), 2);
          assert.equal(count({}), 3);
        },
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
