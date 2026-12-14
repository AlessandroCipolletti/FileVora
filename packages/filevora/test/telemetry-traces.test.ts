import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import {
  context,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
} from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { ERROR_CATALOG } from '../dist/errors/catalog.js';
import { createFilesHandler } from '../dist/http/index.js';
import type { Files } from '../dist/server/index.js';
import { createTestFiles, samplePng } from '../dist/testing/index.js';
import { startLocalStack } from './local-stack.ts';
import { installContextManager, memoryTracing } from './telemetry-helpers.ts';

/**
 * Step 02a: operation spans for the HTTP handler, uploads, URL import, and
 * text files (ADR 0037, D8/D15). Uses an explicit in-memory tracer provider
 * and a fake host server span around each handler call.
 */

const BASE = '/api/files';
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
  init: { body?: string | Uint8Array; headers?: Record<string, string> } = {},
): Promise<{ response: Response; host: string }> {
  return hostTracer.startActiveSpan(
    method,
    { kind: SpanKind.SERVER },
    async (span) => {
      try {
        const response = await handler(
          new Request(`http://app.test${BASE}${pathname}`, {
            method,
            ...init,
          }),
        );
        return { response, host: span.spanContext().spanId };
      } finally {
        span.end();
      }
    },
  );
}

function jsonBody(value: unknown) {
  return {
    body: JSON.stringify(value),
    headers: { 'content-type': 'application/json' },
  };
}

const spans = () => tracing.spans();
const named = (name: string) => spans().filter((span) => span.name === name);
const childrenOf = (parent: string) =>
  spans().filter((span) => span.parentSpanContext?.spanId === parent);
const hostSpan = (id: string) =>
  spans().find((span) => span.spanContext().spanId === id) as ReadableSpan;

function filevoraChildren(parent: string): ReadableSpan[] {
  return childrenOf(parent).filter((span) => span.name.startsWith('filevora.'));
}

function onlyChild(parent: string, name: string): ReadableSpan {
  const found = filevoraChildren(parent);
  assert.deepEqual(
    found.map((span) => span.name),
    [name],
    `exactly one ${name} under the host span`,
  );
  return found[0] as ReadableSpan;
}

/** Every attribute and event attribute value of every span, as one string. */
function everything(): string {
  return JSON.stringify(
    spans().map((span) => ({
      name: span.name,
      attributes: span.attributes,
      events: span.events.map((event) => ({
        name: event.name,
        attributes: event.attributes,
      })),
    })),
  );
}

test('chunked image upload through HTTP: one operation span per request, children for the steps', async () => {
  const harness = await createTestFiles({
    telemetry: { tracerProvider: tracing.provider },
  });
  try {
    const handler = handlerFor(harness.files, harness.principal);
    const png = samplePng();

    const created = await hostRequest(
      handler,
      'POST',
      '/uploads',
      jsonBody({
        filename: 'secret-photo-name.png',
        mimeType: 'image/png',
        bytes: png.byteLength,
      }),
    );
    assert.equal(created.response.status, 201);
    const upload = (await created.response.json()) as { id: string };
    const createSpan = onlyChild(created.host, 'filevora.upload.create');
    assert.equal(
      hostSpan(created.host).attributes['http.route'],
      `${BASE}/uploads`,
    );
    assert.equal(createSpan.kind, SpanKind.INTERNAL);
    assert.equal(createSpan.attributes['filevora.operation'], 'upload.create');
    assert.equal(createSpan.attributes['filevora.route'], 'create-upload');
    assert.equal(createSpan.attributes['filevora.upload.mode'], 'chunked');
    assert.equal(createSpan.attributes['filevora.file.kind'], 'image');
    assert.equal(createSpan.attributes['filevora.bytes'], png.byteLength);
    assert.match(
      String(createSpan.attributes['filevora.file.id']),
      /^file_[A-Za-z0-9_-]+$/,
    );

    const part = await hostRequest(
      handler,
      'PUT',
      `/uploads/${upload.id}/parts/1`,
      { body: png },
    );
    assert.equal(part.response.status, 200);
    const writeSpan = onlyChild(part.host, 'filevora.upload.write');
    assert.equal(
      hostSpan(part.host).attributes['http.route'],
      `${BASE}/uploads/:uploadId/parts/:partNumber`,
    );
    assert.equal(writeSpan.attributes['filevora.route'], 'write-part');
    assert.equal(writeSpan.attributes['filevora.upload.mode'], 'chunked');
    assert.equal(writeSpan.attributes['filevora.bytes'], png.byteLength);

    const complete = await hostRequest(
      handler,
      'POST',
      `/uploads/${upload.id}/complete`,
      jsonBody({}),
    );
    assert.equal(complete.response.status, 200);
    const { file } = (await complete.response.json()) as {
      file: { id: string };
    };
    const completeSpan = onlyChild(complete.host, 'filevora.upload.complete');
    assert.equal(named('filevora.upload.complete').length, 1);
    assert.equal(
      hostSpan(complete.host).attributes['http.route'],
      `${BASE}/uploads/:uploadId/complete`,
    );
    assert.equal(completeSpan.attributes['filevora.route'], 'complete');
    assert.equal(completeSpan.attributes['filevora.upload.mode'], 'chunked');
    assert.equal(completeSpan.attributes['filevora.file.kind'], 'image');
    assert.equal(completeSpan.attributes['filevora.bytes'], png.byteLength);
    assert.equal(completeSpan.attributes['filevora.file.id'], file.id);
    assert.equal(completeSpan.status.code, SpanStatusCode.UNSET);
    const steps = filevoraChildren(completeSpan.spanContext().spanId).map(
      (span) => span.name,
    );
    assert.ok(steps.includes('filevora.upload.sniff'), steps.join(','));
    assert.ok(steps.includes('filevora.upload.assemble'), steps.join(','));
    assert.equal(
      named('filevora.upload.assemble')[0]?.attributes['filevora.bytes'],
      png.byteLength,
    );
    assert.equal(
      named('filevora.upload.assemble')[0]?.attributes['filevora.count'],
      1,
    );
    assert.equal(
      named('filevora.upload.sniff')[0]?.attributes['filevora.file.kind'],
      'image',
    );
    // No scanner configured: no scan span.
    assert.equal(named('filevora.upload.scan').length, 0);

    assert.ok(!everything().includes('secret-photo-name'));
    assert.ok(!everything().includes(`${harness.principal.tenantId}`));
  } finally {
    await harness.close();
  }
});

test('direct SDK calls produce root operation spans; a scanner adds a scan span', async () => {
  const harness = await createTestFiles({
    telemetry: { tracerProvider: tracing.provider },
    safety: {
      scanner: {
        async scan() {
          return 'infected';
        },
      },
    },
  });
  try {
    const png = samplePng();
    const ctx = { principal: harness.principal };
    await context.with(ROOT_CONTEXT, async () => {
      const session = await harness.files.createUpload(
        { filename: 'a.png', mimeType: 'image/png', bytes: png.byteLength },
        ctx,
      );
      await harness.files.writePart(session.id, 1, png, ctx);
      tracing.reset();
      await harness.files.completeUpload(session.id, {}, ctx);
    });
    const completes = named('filevora.upload.complete');
    assert.equal(completes.length, 1);
    const root = completes[0] as ReadableSpan;
    assert.equal(root.parentSpanContext, undefined);
    assert.equal(root.attributes['filevora.operation'], 'upload.complete');
    assert.equal(root.attributes['filevora.route'], undefined);
    assert.equal(root.attributes['filevora.upload.mode'], 'chunked');
    const scan = named('filevora.upload.scan');
    assert.equal(scan.length, 1);
    assert.equal(scan[0]?.parentSpanContext?.spanId, root.spanContext().spanId);
    assert.equal(scan[0]?.attributes['filevora.outcome'], 'failed');
    assert.equal(
      scan[0]?.attributes['filevora.error.code'],
      'MALWARE_DETECTED',
    );
    assert.equal(scan[0]?.status.code, SpanStatusCode.UNSET);
  } finally {
    await harness.close();
  }
});

test('recordTenant and recordIds gate the tenant and the file id', async () => {
  const harness = await createTestFiles({
    telemetry: {
      tracerProvider: tracing.provider,
      recordTenant: true,
      recordIds: false,
    },
  });
  try {
    const handler = handlerFor(harness.files, harness.principal);
    const created = await hostRequest(
      handler,
      'POST',
      '/uploads',
      jsonBody({ filename: 'a.png', mimeType: 'image/png', bytes: 10 }),
    );
    assert.equal(created.response.status, 201);
    const viaHttp = onlyChild(created.host, 'filevora.upload.create');
    await context.with(ROOT_CONTEXT, () =>
      harness.files.createTextFile(
        { text: 'x' },
        { principal: harness.principal },
      ),
    );
    const direct = named('filevora.file.import')[0] as ReadableSpan;
    for (const span of [viaHttp, direct]) {
      assert.equal(
        span.attributes['filevora.tenant.id'],
        harness.principal.tenantId,
      );
      assert.equal(span.attributes['filevora.file.id'], undefined);
    }
  } finally {
    await harness.close();
  }
});

test('createTextFile records the byte length, never the text or the name', async () => {
  const harness = await createTestFiles({
    telemetry: { tracerProvider: tracing.provider },
  });
  try {
    const record = await harness.files.createTextFile(
      { text: 'SECRET-TEXT', name: 'secret-name.txt' },
      { principal: harness.principal },
    );
    const spansFound = named('filevora.file.import');
    assert.equal(spansFound.length, 1);
    const span = spansFound[0] as ReadableSpan;
    assert.equal(span.attributes['filevora.upload.mode'], 'text');
    assert.equal(span.attributes['filevora.bytes'], 11);
    assert.equal(span.attributes['filevora.file.id'], record.id);
    const all = everything();
    assert.ok(!all.includes('SECRET-TEXT'));
    assert.ok(!all.includes('secret-name'));
  } finally {
    await harness.close();
  }
});

test('URL import: a CLIENT download span with the host name only', async () => {
  const png = Buffer.from(samplePng());
  const server = http.createServer((_req, res) => {
    res.writeHead(200, {
      'content-type': 'image/png',
      'content-length': String(png.length),
    });
    res.end(png);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const harness = await createTestFiles({
    telemetry: { tracerProvider: tracing.provider },
    remote: {
      allowPrivate: true,
      allowedPorts: [port],
      connectTimeoutMs: 1000,
      timeoutMs: 4000,
    },
  });
  try {
    const handler = handlerFor(harness.files, harness.principal);
    const { response, host } = await hostRequest(
      handler,
      'POST',
      '/files/from-url',
      jsonBody({
        url: `http://127.0.0.1:${port}/files/secret-token-123/photo.png?sig=abc`,
      }),
    );
    assert.equal(response.status, 202);
    const created = (await response.json()) as { id: string };
    const importSpan = onlyChild(host, 'filevora.file.import');
    assert.equal(
      hostSpan(host).attributes['http.route'],
      `${BASE}/files/from-url`,
    );
    assert.equal(importSpan.attributes['filevora.upload.mode'], 'url');
    assert.equal(importSpan.attributes['filevora.route'], 'from-url');
    assert.equal(importSpan.attributes['filevora.file.id'], created.id);

    await waitVerified(harness.files, created.id, harness.principal);
    const downloads = named('filevora.upload.download');
    assert.equal(downloads.length, 1);
    const download = downloads[0] as ReadableSpan;
    assert.equal(download.kind, SpanKind.CLIENT);
    assert.equal(
      download.parentSpanContext?.spanId,
      importSpan.spanContext().spanId,
    );
    assert.equal(download.attributes['server.address'], '127.0.0.1');
    assert.equal(download.attributes['filevora.bytes'], png.length);
    assert.equal(typeof download.attributes['filevora.duration_ms'], 'number');
    const all = everything();
    for (const secret of ['secret-token-123', 'sig=abc', 'photo.png']) {
      assert.ok(!all.includes(secret), secret);
    }
  } finally {
    await harness.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('4xx leaves the status UNSET; 5xx sets ERROR with the catalog message', async () => {
  const harness = await createTestFiles({
    telemetry: { tracerProvider: tracing.provider },
  });
  try {
    const handler = handlerFor(harness.files, harness.principal);
    const missing = await hostRequest(handler, 'GET', '/files/unknown');
    assert.equal(missing.response.status, 404);
    const read = onlyChild(missing.host, 'filevora.file.read');
    assert.equal(
      hostSpan(missing.host).attributes['http.route'],
      `${BASE}/files/:fileId`,
    );
    assert.equal(read.status.code, SpanStatusCode.UNSET);
    assert.equal(read.attributes['error.type'], 'FILE_NOT_FOUND');
    assert.equal(read.attributes['filevora.error.code'], 'FILE_NOT_FOUND');
    assert.equal(read.events.length, 0);

    // Unmatched path: no Filevora span, no http.route.
    const unmatched = await hostRequest(handler, 'GET', '/no/such/route/here');
    assert.equal(unmatched.response.status, 404);
    assert.equal(filevoraChildren(unmatched.host).length, 0);
    assert.equal(hostSpan(unmatched.host).attributes['http.route'], undefined);
  } finally {
    await harness.close();
  }

  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-telemetry-5xx-'));
  const stack = await startLocalStack(dir, {
    telemetry: { tracerProvider: tracing.provider },
  });
  const principal = { id: 'user-a', tenantId: 'tenant-a' };
  try {
    const handler = handlerFor(stack.files, principal);
    const png = samplePng();
    const grant = await hostRequest(
      handler,
      'POST',
      '/uploads/direct',
      jsonBody({
        filename: 'a.png',
        mimeType: 'image/png',
        bytes: png.byteLength,
        mode: 'single',
      }),
    );
    assert.equal(grant.response.status, 201);
    const direct = onlyChild(grant.host, 'filevora.upload.create');
    assert.equal(direct.attributes['filevora.upload.mode'], 'direct');
    assert.equal(direct.attributes['filevora.route'], 'direct-upload');
    const { uploadId } = (await grant.response.json()) as { uploadId: string };
    await stack.closeEmulator();
    const failed = await hostRequest(
      handler,
      'POST',
      `/uploads/direct/${uploadId}/complete`,
      jsonBody({}),
    );
    assert.equal(failed.response.status, 503);
    const span = onlyChild(failed.host, 'filevora.upload.complete');
    assert.equal(span.status.code, SpanStatusCode.ERROR);
    assert.equal(span.attributes['error.type'], 'STORAGE_UNAVAILABLE');
    assert.equal(span.attributes['filevora.upload.mode'], 'direct');
    const exception = span.events.find((event) => event.name === 'exception');
    assert.equal(
      exception?.attributes?.['exception.message'],
      ERROR_CATALOG.STORAGE_UNAVAILABLE.message,
    );
  } finally {
    await stack.files.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an SSE progress response ends its operation span when it is returned', async () => {
  const harness = await createTestFiles({
    telemetry: { tracerProvider: tracing.provider },
  });
  try {
    const record = await harness.files.createTextFile(
      { text: 'hello' },
      { principal: harness.principal },
    );
    tracing.reset();
    const handler = handlerFor(harness.files, harness.principal);
    const { response, host } = await hostRequest(
      handler,
      'GET',
      `/files/${record.id}/progress`,
      { headers: { accept: 'text/event-stream' } },
    );
    assert.equal(response.status, 200);
    // Exported (ended) before the stream body is read.
    const read = onlyChild(host, 'filevora.job.read');
    assert.equal(read.attributes['filevora.route'], 'progress');
    await response.text();
    assert.equal(
      spans().filter((span) => span.name.startsWith('filevora.')).length,
      1,
    );
  } finally {
    await harness.close();
  }
});

test('telemetry disabled: no spans and the same HTTP responses', async () => {
  // A provider of its own: background work from earlier tests in this file
  // (sync jobs still settling after their harness closed) can end spans on
  // the shared provider while this test runs, which made the assertion
  // below flaky on slow runners. Host spans still go to the shared one.
  const own = memoryTracing();
  const harness = await createTestFiles({
    telemetry: { enabled: false, tracerProvider: own.provider },
  });
  try {
    const handler = handlerFor(harness.files, harness.principal);
    const png = samplePng();
    const created = await hostRequest(
      handler,
      'POST',
      '/uploads',
      jsonBody({
        filename: 'a.png',
        mimeType: 'image/png',
        bytes: png.byteLength,
      }),
    );
    assert.equal(created.response.status, 201);
    const upload = (await created.response.json()) as { id: string };
    const part = await hostRequest(
      handler,
      'PUT',
      `/uploads/${upload.id}/parts/1`,
      { body: png },
    );
    assert.equal(part.response.status, 200);
    const complete = await hostRequest(
      handler,
      'POST',
      `/uploads/${upload.id}/complete`,
      jsonBody({}),
    );
    assert.equal(complete.response.status, 200);
    const missing = await hostRequest(handler, 'GET', '/files/unknown');
    assert.equal(missing.response.status, 404);
    await harness.files.createTextFile(
      { text: 'x' },
      { principal: harness.principal },
    );
    assert.deepEqual(
      own
        .spans()
        .filter((span) => span.name.startsWith('filevora.'))
        .map((span) => span.name),
      [],
    );
    for (const host of [created, part, complete, missing]) {
      assert.equal(hostSpan(host.host).attributes['http.route'], undefined);
    }
  } finally {
    await harness.close();
    await own.shutdown();
  }
});

async function waitVerified(
  files: Files,
  id: string,
  principal: { id: string; tenantId: string },
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 8000) {
    const record = await files.get(id, { principal });
    if (record.uploadState === 'verified' && record.processingState !== 'none')
      return;
    if (record.processingState === 'failed') {
      throw new Error('remote import failed');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('remote import did not finish');
}
