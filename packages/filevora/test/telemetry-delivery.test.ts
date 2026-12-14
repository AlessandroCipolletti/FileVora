import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { createFilesHandler } from '../dist/http/index.js';
import { openBackend } from '../dist/metadata/backend.js';
import { signDeliveryToken } from '../dist/security/delivery.js';
import {
  createTestFiles,
  samplePng,
  uploadBytes,
  type TestFiles,
} from '../dist/testing/index.js';
import type { FileRecord } from '../dist/types/index.js';
import type { MeterProvider } from '@opentelemetry/sdk-metrics';
import {
  installContextManager,
  memoryMetrics,
  memoryTracing,
} from './telemetry-helpers.ts';

/**
 * Step 02b: delivery URL minting and serving spans (ADR 0037, D8/D14/D18).
 * An explicit in-memory tracer provider and a fake host SERVER span around
 * each handler call, like `telemetry-traces.test.ts`.
 */

const BASE = '/api/files';
const ORIGIN = 'http://app.test';
const SECRET = 'filevora-test-signing-secret';
const SLOW = { timeout: 240_000 };
const tracing = memoryTracing();
const hostTracer = tracing.provider.getTracer('host-app');
let restoreContext: () => void;
let root = '';
let video = '';

before(() => {
  restoreContext = installContextManager();
  root = mkdtempSync(path.join(tmpdir(), 'filevora-telemetry-delivery-'));
  if (spawnSync('ffmpeg', ['-version']).status !== 0) return;
  if (spawnSync('ffprobe', ['-version']).status !== 0) return;
  const out = path.join(root, 'clip.mp4');
  const result = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=30:duration=4',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=4',
      '-shortest',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      out,
    ],
    { encoding: 'utf8' },
  );
  if (result.status === 0) video = out;
});

after(async () => {
  await tracing.shutdown();
  restoreContext();
  if (root) rmSync(root, { recursive: true, force: true });
});

beforeEach(() => tracing.reset());

function handlerFor(harness: TestFiles) {
  return createFilesHandler({
    files: harness.files,
    authenticate: async () => harness.principal,
    authorize: async () => true,
    policy: async () => ({}),
    basePath: BASE,
  });
}

async function harnessWith(
  overrides: Parameters<typeof createTestFiles>[0] = {},
): Promise<TestFiles> {
  return createTestFiles({
    defaults: { allowPublicFiles: true },
    ...overrides,
    telemetry: { tracerProvider: tracing.provider, ...overrides.telemetry },
  });
}

/** Run the handler inside a host SERVER span; the body is read before the span ends. */
async function hostRequest(
  handler: (request: Request) => Promise<Response>,
  pathname: string,
  init: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ response: Response; body: Uint8Array; host: string }> {
  return hostTracer.startActiveSpan(
    init.method ?? 'GET',
    { kind: SpanKind.SERVER },
    async (span) => {
      try {
        const response = await handler(
          new Request(`${ORIGIN}${BASE}${pathname}`, {
            method: init.method ?? 'GET',
            ...(init.headers ? { headers: init.headers } : {}),
            redirect: 'manual',
          }),
        );
        const body = new Uint8Array(await response.arrayBuffer());
        return { response, body, host: span.spanContext().spanId };
      } finally {
        span.end();
      }
    },
  );
}

/** The handler-relative path of a URL minted with `baseUrl: ORIGIN + BASE`. */
function pathOf(url: string): string {
  assert.ok(url.startsWith(`${ORIGIN}${BASE}/`), url);
  return url.slice(`${ORIGIN}${BASE}`.length);
}

const spans = () => tracing.spans();
const named = (name: string) => spans().filter((span) => span.name === name);
const hostSpan = (id: string) =>
  spans().find((span) => span.spanContext().spanId === id) as ReadableSpan;

function filevoraChildren(parent: string): ReadableSpan[] {
  return spans().filter(
    (span) =>
      span.parentSpanContext?.spanId === parent &&
      span.name.startsWith('filevora.'),
  );
}

function onlyServe(host: string): ReadableSpan {
  const found = filevoraChildren(host);
  assert.deepEqual(
    found.map((span) => span.name),
    ['filevora.delivery.serve'],
    'exactly one filevora.delivery.serve under the host span',
  );
  return found[0] as ReadableSpan;
}

/** Every span name, attribute, and event value, as one string. */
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

function contentToken(url: string): string {
  const match = /\/content\/([^/?#]+)$/.exec(url);
  assert.ok(match?.[1], `content token in ${url}`);
  return match[1];
}

async function withHarness(
  overrides: Parameters<typeof createTestFiles>[0],
  run: (harness: TestFiles, png: FileRecord) => Promise<void>,
): Promise<void> {
  const harness = await harnessWith(overrides);
  try {
    const png = await uploadBytes(
      harness,
      samplePng(),
      'secret-photo-name.png',
      'image/png',
    );
    await run(harness, png);
  } finally {
    await harness.close();
  }
}

const ctxOf = (harness: TestFiles) => ({ principal: harness.principal });

test('/content/:token from signUrl: one serve span of kind content, never the token', async () => {
  await withHarness({}, async (harness, png) => {
    const handler = handlerFor(harness);
    const signed = await harness.files.signUrl(
      png.id,
      { baseUrl: `${ORIGIN}${BASE}` },
      ctxOf(harness),
    );
    const mint = named('filevora.delivery.sign');
    assert.equal(mint.length, 1);
    assert.equal(mint[0]?.attributes['filevora.file.id'], png.id);
    assert.equal(mint[0]?.attributes['filevora.operation'], 'delivery.sign');
    tracing.reset();

    const token = contentToken(signed.url);
    const { response, body, host } = await hostRequest(
      handler,
      pathOf(signed.url),
    );
    assert.equal(response.status, 200);
    assert.equal(body.byteLength, png.bytes);

    const serve = onlyServe(host);
    assert.equal(serve.kind, SpanKind.INTERNAL);
    assert.equal(serve.attributes['filevora.operation'], 'delivery.sign');
    assert.equal(serve.attributes['filevora.route'], 'content');
    assert.equal(serve.attributes['filevora.delivery.kind'], 'content');
    assert.equal(serve.attributes['filevora.delivery.range'], false);
    assert.equal(serve.attributes['filevora.bytes'], png.bytes);
    assert.equal(serve.attributes['filevora.file.id'], png.id);
    assert.equal(serve.status.code, SpanStatusCode.UNSET);
    assert.equal(
      hostSpan(host).attributes['http.route'],
      `${BASE}/content/:token`,
    );
    const dump = everything();
    assert.ok(!dump.includes(token), 'no attribute or name holds the token');
    assert.ok(!dump.includes(`/content/${token}`));
    assert.ok(!dump.includes('secret-photo-name'));
  });
});

test('signProxyUrl gives kind proxy; a Range request records range and the slice size', async () => {
  await withHarness({}, async (harness, png) => {
    const handler = handlerFor(harness);
    const signed = await harness.files.signProxyUrl(
      png.id,
      { baseUrl: `${ORIGIN}${BASE}` },
      ctxOf(harness),
    );
    const mint = named('filevora.delivery.sign');
    assert.equal(mint.length, 1, 'signProxyUrl and signUrl share one span');
    assert.equal(mint[0]?.attributes['filevora.delivery.kind'], 'proxy');
    tracing.reset();

    const { response, body, host } = await hostRequest(
      handler,
      pathOf(signed.url),
      { headers: { range: 'bytes=0-9' } },
    );
    assert.equal(response.status, 206);
    assert.equal(body.byteLength, 10);
    const serve = onlyServe(host);
    assert.equal(serve.attributes['filevora.delivery.kind'], 'proxy');
    assert.equal(serve.attributes['filevora.delivery.range'], true);
    assert.equal(serve.attributes['filevora.bytes'], 10);
    assert.ok(!everything().includes(contentToken(signed.url)));
  });
});

test('download ticket: kind content, the filename never reaches telemetry', async () => {
  await withHarness({}, async (harness, png) => {
    const handler = handlerFor(harness);
    const ticket = await harness.files.mintDownloadTicket(
      png.id,
      { filename: 'secret-invoice-2026.pdf', baseUrl: `${ORIGIN}${BASE}` },
      ctxOf(harness),
    );
    const mint = named('filevora.delivery.sign');
    assert.equal(mint.length, 1);
    assert.equal(mint[0]?.attributes['filevora.delivery.kind'], 'content');

    const { response, host } = await hostRequest(handler, pathOf(ticket.url));
    assert.equal(response.status, 200);
    assert.match(
      response.headers.get('content-disposition') ?? '',
      /secret-invoice-2026\.pdf/,
    );
    const serve = onlyServe(host);
    assert.equal(serve.attributes['filevora.delivery.kind'], 'content');
    const dump = everything();
    assert.ok(!dump.includes('secret-invoice'));
    assert.ok(!dump.includes(contentToken(ticket.url)));
  });
});

test('public file /public/:fileId/:version: kind public', async () => {
  await withHarness({}, async (harness, png) => {
    const handler = handlerFor(harness);
    await harness.files.setVisibility(png.id, 'public', ctxOf(harness));
    const visibility = named('filevora.file.visibility');
    assert.equal(visibility.length, 1);
    assert.equal(visibility[0]?.attributes['filevora.file.id'], png.id);
    assert.ok(!JSON.stringify(visibility[0]?.attributes).includes('public'));
    tracing.reset();

    const { response, body, host } = await hostRequest(
      handler,
      `/public/${png.id}/_original`,
    );
    assert.equal(response.status, 200);
    assert.equal(body.byteLength, png.bytes);
    const serve = onlyServe(host);
    assert.equal(serve.attributes['filevora.route'], 'public-content');
    assert.equal(serve.attributes['filevora.delivery.kind'], 'public');
    assert.equal(serve.attributes['filevora.file.id'], png.id);
    assert.equal(serve.attributes['filevora.bytes'], png.bytes);
    assert.equal(
      hostSpan(host).attributes['http.route'],
      `${BASE}/public/:fileId/:version`,
    );
  });
});

test('expired token: 403 unchanged, span status UNSET with error.type', async () => {
  await withHarness({}, async (harness, png) => {
    const handler = handlerFor(harness);
    const token = signDeliveryToken(SECRET, {
      fileId: png.id,
      version: 'original',
      exp: Math.floor(Date.now() / 1000) - 60,
      salt: '',
    });
    const { response, body, host } = await hostRequest(
      handler,
      `/content/${token}`,
    );
    assert.equal(response.status, 403);
    assert.equal(
      (JSON.parse(new TextDecoder().decode(body)) as { code: string }).code,
      'DELIVERY_EXPIRED',
    );
    const serve = onlyServe(host);
    assert.equal(serve.status.code, SpanStatusCode.UNSET);
    assert.equal(serve.attributes['error.type'], 'DELIVERY_EXPIRED');
    assert.equal(serve.attributes['filevora.error.code'], 'DELIVERY_EXPIRED');
    assert.equal(serve.events.length, 0, 'no exception event for a 4xx');
    assert.ok(!everything().includes(token));
  });
});

test('direct SDK openOriginal without HTTP: one serve span of its own', async () => {
  await withHarness({}, async (harness, png) => {
    const signed = await harness.files.signUrl(
      png.id,
      { baseUrl: `${ORIGIN}${BASE}` },
      ctxOf(harness),
    );
    tracing.reset();
    const opened = await harness.files.openOriginal(contentToken(signed.url));
    if (!(opened.body instanceof Uint8Array)) await opened.body.cancel();
    const serve = named('filevora.delivery.serve');
    assert.equal(serve.length, 1);
    assert.equal(serve[0]?.attributes['filevora.delivery.kind'], 'content');
    assert.equal(serve[0]?.attributes['filevora.file.id'], png.id);
    assert.equal(serve[0]?.attributes['filevora.route'], undefined);
  });
});

test('getDeliveryUrls twice: the second span is a delivery cache hit', async (t) => {
  if (!process.env.REDIS_URL) {
    t.skip('REDIS_URL is not set (the delivery URL cache needs Redis)');
    return;
  }
  await withHarness({}, async (harness, png) => {
    assert.equal(png.processingState, 'ready');
    tracing.reset();
    const input = { baseUrl: `${ORIGIN}${BASE}`, proxy: true };
    await harness.files.getDeliveryUrls(png.id, input, ctxOf(harness));
    await harness.files.getDeliveryUrls(png.id, input, ctxOf(harness));
    const mint = named('filevora.delivery.sign');
    assert.equal(mint.length, 2);
    assert.equal(mint[0]?.attributes['filevora.delivery.cache_hit'], false);
    assert.equal(mint[1]?.attributes['filevora.delivery.cache_hit'], true);
    assert.equal(mint[1]?.attributes['filevora.file.id'], png.id);
    assert.ok(!everything().includes('/content/'));
  });
});

test('revokeUrls, reads, and tag/attr writes get one operation span each, without values', async () => {
  await withHarness({}, async (harness, png) => {
    const ctx = ctxOf(harness);
    tracing.reset();
    await harness.files.revokeUrls(png.id, ctx);
    await harness.files.get(png.id, ctx);
    await harness.files.list({}, ctx);
    await harness.files.addTags(png.id, [{ tag: 'secret-tag-value' }], ctx);
    await harness.files.patchAttrs(png.id, { secretKey: 'secret-attr' }, ctx);
    assert.deepEqual(
      spans()
        .filter((span) => span.name.startsWith('filevora.'))
        .map((span) => span.name),
      [
        'filevora.delivery.revoke',
        'filevora.file.read',
        'filevora.file.list',
        'filevora.file.visibility',
        'filevora.file.visibility',
      ],
      'nested get calls reuse the operation span',
    );
    assert.equal(
      named('filevora.delivery.revoke')[0]?.attributes['filevora.file.id'],
      png.id,
    );
    assert.equal(
      named('filevora.file.read')[0]?.attributes['filevora.file.id'],
      png.id,
    );
    const dump = everything();
    assert.ok(!dump.includes('secret-tag-value'));
    assert.ok(!dump.includes('secret-attr'));
    assert.ok(!dump.includes('secretKey'));
  });
});

test('internal reads outside an operation start no file.read span', async () => {
  await withHarness({}, async (harness, png) => {
    tracing.reset();
    // `touch` is not an operation; its existence check uses the private
    // reader, so worker and service code never nest `filevora.file.read`.
    await harness.files.touch(png.id, ctxOf(harness));
    assert.deepEqual(named('filevora.file.read'), []);
    // signProxyUrl / mintDownloadTicket: one mint span, no nested reads.
    await harness.files.signProxyUrl(
      png.id,
      { baseUrl: `${ORIGIN}${BASE}` },
      ctxOf(harness),
    );
    await harness.files.mintDownloadTicket(
      png.id,
      { baseUrl: `${ORIGIN}${BASE}` },
      ctxOf(harness),
    );
    assert.deepEqual(
      spans()
        .filter((span) => span.name.startsWith('filevora.'))
        .map((span) => span.name),
      ['filevora.delivery.sign', 'filevora.delivery.sign'],
    );
  });
});

test('pre-1.4 custom version named hls: /public/{id}/hls stays a 200 of kind public', async () => {
  await withHarness({}, async (harness, png) => {
    const sql = await openBackend(harness.files.config);
    try {
      const row = await sql.get<{ original_object_key: string; bytes: number }>(
        'SELECT original_object_key, bytes FROM files WHERE id = ?',
        [png.id],
      );
      assert.ok(row);
      await sql.run(
        `INSERT INTO variants (id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, checksum, status, created_at)
         VALUES (?, ?, 'hls', 'legacy', 1, ?, 'image/png', ?, 'x', 'ready', ?)`,
        [
          'var_legacy_hls',
          png.id,
          row.original_object_key,
          row.bytes,
          new Date().toISOString(),
        ],
      );
    } finally {
      await sql.close();
    }
    await harness.files.setVisibility(png.id, 'public', ctxOf(harness));
    tracing.reset();
    const handler = handlerFor(harness);
    const legacy = await hostRequest(handler, `/public/${png.id}/hls`);
    assert.equal(legacy.response.status, 200);
    assert.equal(legacy.response.headers.get('content-type'), 'image/png');
    const serve = onlyServe(legacy.host);
    assert.equal(serve.attributes['filevora.delivery.kind'], 'public');
    assert.equal(serve.attributes['filevora.bytes'], png.bytes);
    assert.equal(
      hostSpan(legacy.host).attributes['http.route'],
      `${BASE}/public/:fileId/:version`,
    );
  });
});

/** Status, selected headers, and body size of each token route, for a harness. */
async function tokenRouteAnswers(
  overrides: Parameters<typeof createTestFiles>[0],
): Promise<{ answers: unknown[]; hosts: string[] }> {
  const harness = await createTestFiles({
    defaults: { allowPublicFiles: true },
    ...overrides,
  });
  try {
    const png = await uploadBytes(harness, samplePng(), 'p.png', 'image/png');
    const handler = handlerFor(harness);
    const proxy = await harness.files.signProxyUrl(
      png.id,
      { baseUrl: `${ORIGIN}${BASE}` },
      ctxOf(harness),
    );
    const expired = signDeliveryToken(SECRET, {
      fileId: png.id,
      version: 'original',
      exp: Math.floor(Date.now() / 1000) - 60,
      salt: '',
    });
    const requests: Array<[string, Record<string, string>?]> = [
      [pathOf(proxy.url)],
      [pathOf(proxy.url), { range: 'bytes=0-9' }],
      [`/content/${expired}`],
      [`/content/hls/${'x'.repeat(24)}/master.m3u8`],
      [`/public/${png.id}/_original`],
    ];
    const answers: unknown[] = [];
    const hosts: string[] = [];
    const run = async () => {
      for (const [pathname, headers] of requests) {
        const { response, body, host } = await hostRequest(
          handler,
          pathname,
          headers ? { headers } : {},
        );
        hosts.push(host);
        answers.push({
          pathname: pathname.replace(png.id, 'ID'),
          status: response.status,
          type: response.headers.get('content-type'),
          range: response.headers.get('content-range'),
          bytes: body.byteLength,
        });
      }
    };
    await run();
    await harness.files.setVisibility(png.id, 'public', ctxOf(harness));
    requests.push([`/public/${png.id}/hls`]);
    await run();
    return {
      answers: answers.map((answer) => ({
        ...(answer as Record<string, unknown>),
        pathname: undefined,
      })),
      hosts,
    };
  } finally {
    await harness.close();
  }
}

test('telemetry off: token routes answer exactly as with telemetry on', async () => {
  const on = await tokenRouteAnswers({
    telemetry: { tracerProvider: tracing.provider },
  });
  assert.ok(named('filevora.delivery.serve').length > 0);
  tracing.reset();
  const off = await tokenRouteAnswers({ telemetry: { enabled: false } });
  assert.deepEqual(off.answers, on.answers);
  assert.deepEqual(
    spans().filter((span) => span.name.startsWith('filevora.')),
    [],
    'no Filevora span with telemetry off',
  );
  for (const host of off.hosts) {
    assert.equal(hostSpan(host).attributes['http.route'], undefined);
  }
});

// ---- HLS (needs FFmpeg with libx264) ----

const HLS = { defaultRenditions: [360], segmentSeconds: 2 };

async function uploadVideo(harness: TestFiles): Promise<FileRecord> {
  const body = new Uint8Array(readFileSync(video));
  const ctx = ctxOf(harness);
  const session = await harness.files.createUpload(
    {
      filename: 'secret-clip.mp4',
      mimeType: 'video/mp4',
      bytes: body.byteLength,
      preset: 'video-hls',
    },
    ctx,
  );
  for (let part = 1; part <= session.partCount; part += 1) {
    const start = (part - 1) * session.partSize;
    await harness.files.writePart(
      session.id,
      part,
      body.subarray(start, start + session.partSize),
      ctx,
    );
  }
  return harness.files.completeUpload(session.id, {}, ctx);
}

/** URIs of a playlist (non-comment lines plus `EXT-X-MAP` init files). */
function playlistUris(text: string): string[] {
  const uris: string[] = [];
  for (const line of text.split('\n').map((value) => value.trim())) {
    if (!line) continue;
    const map = /URI="([^"]+)"/.exec(line);
    if (line.startsWith('#')) {
      if (map?.[1] && line.startsWith('#EXT-X-MAP')) uris.push(map[1]);
      continue;
    }
    uris.push(line);
  }
  return uris;
}

interface HlsRun {
  harness: TestFiles;
  file: FileRecord;
  packageId: string;
  masterUrl: string;
  token: string;
  /** Host span ids per request kind. */
  playlists: string[];
  media: string[];
  /** Package sub-paths of the init file and the two segments. */
  mediaPaths: string[];
  /** `filevora.storage.put` spans recorded while uploading and packaging. */
  storagePutSpans: number;
}

/** Master, one rendition playlist, its init file, and two segments through the handler. */
async function playHls(
  telemetry: { segmentSpans?: boolean; meterProvider?: MeterProvider },
  run: (result: HlsRun) => Promise<void>,
): Promise<void> {
  const harness = await harnessWith({ hls: HLS, telemetry });
  try {
    const file = await uploadVideo(harness);
    const info = await harness.files.getHlsInfo(file.id, ctxOf(harness));
    const hlsUrl = await harness.files.getHlsUrl(
      file.id,
      { baseUrl: `${ORIGIN}${BASE}` },
      ctxOf(harness),
    );
    const mint = named('filevora.delivery.sign').at(-1);
    assert.equal(mint?.attributes['filevora.delivery.kind'], 'hls_playlist');
    const token = /\/content\/hls\/([^/]+)\//.exec(hlsUrl.url)?.[1] ?? '';
    assert.ok(token.length > 0);
    const storagePutSpans = named('filevora.storage.put').length;
    tracing.reset();

    const handler = handlerFor(harness);
    const playlists: string[] = [];
    const media: string[] = [];
    const mediaPaths: string[] = [];
    const master = await hostRequest(handler, pathOf(hlsUrl.url));
    assert.equal(master.response.status, 200);
    playlists.push(master.host);
    const renditionUri = playlistUris(new TextDecoder().decode(master.body))[0];
    assert.ok(renditionUri, 'master lists a rendition');
    const renditionUrl = new URL(renditionUri, hlsUrl.url).href;
    const rendition = await hostRequest(handler, pathOf(renditionUrl));
    assert.equal(rendition.response.status, 200);
    playlists.push(rendition.host);
    const objects = playlistUris(new TextDecoder().decode(rendition.body));
    const init = objects.find((uri) => /init/.test(uri));
    const segments = objects.filter((uri) => uri !== init).slice(0, 2);
    assert.ok(init, 'fMP4 init file');
    assert.equal(segments.length, 2);
    for (const uri of [init, ...segments]) {
      const { response, host } = await hostRequest(
        handler,
        pathOf(new URL(uri, renditionUrl).href),
      );
      assert.ok([200, 206, 302].includes(response.status), uri);
      media.push(host);
      const objectUrl = new URL(uri, renditionUrl).href;
      mediaPaths.push(
        objectUrl.slice(objectUrl.indexOf(`/${token}/`) + token.length + 2),
      );
    }
    await run({
      harness,
      file,
      packageId: info.packageId,
      masterUrl: hlsUrl.url,
      token,
      playlists,
      media,
      mediaPaths,
      storagePutSpans,
    });
  } finally {
    await harness.close();
  }
}

function assertHlsPrivacy(result: HlsRun): void {
  const dump = everything();
  assert.ok(!dump.includes(result.token), 'no HLS token');
  assert.ok(!dump.includes(result.packageId), 'no package id');
  assert.ok(!dump.includes('_hls/'), 'no object key');
  assert.ok(!dump.includes('X-Amz'), 'no presigned URL');
  assert.ok(!dump.includes('secret-clip'), 'no filename');
}

test(
  'HLS default: serve spans for playlists only, none for init and segments',
  SLOW,
  async (t) => {
    if (!video) {
      t.skip('ffmpeg with libx264 is not available');
      return;
    }
    await playHls({}, async (result) => {
      for (const host of result.playlists) {
        const serve = onlyServe(host);
        assert.equal(
          serve.attributes['filevora.delivery.kind'],
          'hls_playlist',
        );
        assert.equal(serve.attributes['filevora.route'], 'hls-content');
        assert.equal(serve.attributes['filevora.file.id'], result.file.id);
        assert.equal(typeof serve.attributes['filevora.bytes'], 'number');
        assert.equal(
          hostSpan(host).attributes['http.route'],
          `${BASE}/content/hls/:token/:hlsPath`,
        );
      }
      for (const host of result.media) {
        assert.deepEqual(
          filevoraChildren(host),
          [],
          'no span for init/segments',
        );
        assert.equal(
          hostSpan(host).attributes['http.route'],
          `${BASE}/content/hls/:token/:hlsPath`,
        );
      }
      assert.equal(named('filevora.delivery.serve').length, 2);
      assert.ok(!everything().includes('hls_segment'));
      assertHlsPrivacy(result);

      // Direct SDK calls follow the same rule: a segment opens no span, a
      // playlist opens its own serve span.
      tracing.reset();
      const segment = await result.harness.files.openHlsPrivate(
        result.token,
        result.mediaPaths[1] as string,
      );
      if (segment.kind === 'body' && !(segment.body instanceof Uint8Array)) {
        await segment.body.cancel();
      }
      assert.deepEqual(named('filevora.delivery.serve'), []);
      await result.harness.files.openHlsPrivate(result.token, 'master.m3u8');
      const direct = named('filevora.delivery.serve');
      assert.equal(direct.length, 1);
      assert.equal(
        direct[0]?.attributes['filevora.delivery.kind'],
        'hls_playlist',
      );
      assert.equal(direct[0]?.attributes['filevora.file.id'], result.file.id);

      // `/public/{id}/hls`: the 302 to the master playlist is kind `redirect`.
      const { harness, file } = result;
      await harness.files.setVisibility(file.id, 'public', ctxOf(harness));
      tracing.reset();
      const handler = handlerFor(harness);
      const redirect = await hostRequest(handler, `/public/${file.id}/hls`);
      assert.equal(redirect.response.status, 302);
      assert.equal(
        redirect.response.headers.get('location'),
        'hls/master.m3u8',
      );
      const serve = onlyServe(redirect.host);
      assert.equal(serve.attributes['filevora.delivery.kind'], 'redirect');
      assert.equal(serve.attributes['filevora.route'], 'public-content');
      assert.equal(serve.status.code, SpanStatusCode.UNSET);
      assert.equal(serve.attributes['error.type'], undefined);

      const publicMaster = await hostRequest(
        handler,
        `/public/${file.id}/hls/master.m3u8`,
      );
      assert.equal(publicMaster.response.status, 200);
      const publicServe = onlyServe(publicMaster.host);
      assert.equal(publicServe.attributes['filevora.route'], 'hls-public');
      assert.equal(
        publicServe.attributes['filevora.delivery.kind'],
        'hls_playlist',
      );
      assert.equal(
        hostSpan(publicMaster.host).attributes['http.route'],
        `${BASE}/public/:fileId/hls/:hlsPath`,
      );
      assertHlsPrivacy(result);
    });
  },
);

test(
  'HLS with segmentSpans: init and segment requests get hls_segment serve spans',
  SLOW,
  async (t) => {
    if (!video) {
      t.skip('ffmpeg with libx264 is not available');
      return;
    }
    await playHls({ segmentSpans: true }, async (result) => {
      for (const host of result.media) {
        const serve = onlyServe(host);
        assert.equal(serve.attributes['filevora.delivery.kind'], 'hls_segment');
        assert.equal(serve.attributes['filevora.file.id'], result.file.id);
      }
      assert.equal(named('filevora.delivery.serve').length, 5);
      assertHlsPrivacy(result);
    });
  },
);

test(
  'prompt test 10 (metrics): HLS segment requests are counted without spans; suppressed segment PUTs still count',
  SLOW,
  async (t) => {
    if (!video) {
      t.skip('ffmpeg with libx264 is not available');
      return;
    }
    const meters = memoryMetrics();
    try {
      await playHls({ meterProvider: meters.provider }, async (result) => {
        for (const host of result.media) {
          assert.deepEqual(filevoraChildren(host), [], 'no segment spans');
        }
        assert.equal(named('filevora.delivery.serve').length, 2);
        const { resourceMetrics } = await meters.collect();
        const metric = (name: string) =>
          resourceMetrics.scopeMetrics
            .flatMap((scope) => scope.metrics)
            .find((entry) => entry.descriptor.name === name);
        const deliveries = metric('filevora.delivery.count')?.dataPoints ?? [];
        const count = (kind: string, statusClass?: string) =>
          deliveries
            .filter(
              (point) =>
                point.attributes['filevora.delivery.kind'] === kind &&
                (!statusClass ||
                  point.attributes['filevora.status_class'] === statusClass),
            )
            .reduce((sum, point) => sum + Number(point.value), 0);
        // The init file and two segments, as `hls_segment` (302 to storage
        // in the default redirect mode, else 200/206); two playlists.
        assert.equal(count('hls_segment'), result.media.length);
        assert.equal(count('hls_segment'), 3);
        assert.equal(count('hls_playlist', '2xx'), 2);
        const bytes = (kind: string) =>
          (metric('filevora.delivery.bytes')?.dataPoints ?? [])
            .filter(
              (point) => point.attributes['filevora.delivery.kind'] === kind,
            )
            .reduce((sum, point) => sum + Number(point.value), 0);
        assert.ok(bytes('hls_playlist') > 0);
        // A 302 counts no bytes; proxied segments count their length.
        if (count('hls_segment', '3xx') === 3) {
          assert.equal(bytes('hls_segment'), 0);
        } else {
          assert.ok(bytes('hls_segment') > 0);
        }
        // Segment PUTs run with spans suppressed (D14) but are still timed.
        const puts = (
          metric('filevora.storage.operation.duration')?.dataPoints ?? []
        )
          .filter(
            (point) => point.attributes['filevora.storage.operation'] === 'put',
          )
          .reduce(
            (sum, point) => sum + (point.value as { count: number }).count,
            0,
          );
        assert.ok(
          puts > result.storagePutSpans,
          `put metrics ${puts} vs put spans ${result.storagePutSpans}`,
        );
      });
    } finally {
      await meters.shutdown();
    }
  },
);
