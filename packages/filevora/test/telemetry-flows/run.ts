import assert from 'node:assert/strict';
import { encodeEventCursor } from '../../dist/events/outbox.js';
import { openBackend } from '../../dist/metadata/backend.js';
import { signDeliveryToken } from '../../dist/security/delivery.js';
import { samplePdf, samplePng, sampleMp4 } from '../../dist/testing/index.js';
import { runWorker } from '../../dist/worker/run.js';
import { workerConfigOptions } from '../../dist/worker/supervisor.js';
import { BASE, type FlowStack, ORIGIN, SCAN_CODE, SECRETS } from './setup.ts';

export interface FlowResult {
  /** `[step, HTTP status]` in run order (deterministic across telemetry setups). */
  steps: Array<[string, number]>;
  tokens: string[];
  urls: string[];
  objectKeys: string[];
  /** `{tenantHash}` prefixes of object keys. */
  keyPrefixes: string[];
  fileIds: string[];
  jobIds: string[];
  eventIds: string[];
  uploadIds: string[];
  /** Seeded secrets that came back in a response (the flows really carried them). */
  echoed: string[];
  hls: boolean;
}

type Json = Record<string, unknown>;

/** Every string (and object key) in a JSON value. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      strings(item, out);
    }
  }
  return out;
}

const pathOf = (url: string): string => {
  assert.ok(url.startsWith(`${ORIGIN}${BASE}/`), url);
  return url.slice(`${ORIGIN}${BASE}`.length);
};

/**
 * Run every flow. Each step asserts its expected status, so a run that
 * returns proves every operation still works under the given telemetry setup.
 */
export async function runAllFlows(
  stack: FlowStack,
  options: {
    hls?: boolean;
    /** Runs while the in-process worker runs (collect the queue-depth gauge). */
    duringWorker?: () => Promise<void>;
  } = {},
): Promise<FlowResult> {
  const { files, handler, peers } = stack;
  const ctx = {
    principal: { id: SECRETS.ownerId, tenantId: SECRETS.tenantId },
  };
  const steps: Array<[string, number]> = [];
  const seen = new Set<string>();
  const remember = (value: unknown) => {
    for (const item of strings(value)) seen.add(item);
  };

  async function call(
    step: string,
    method: string,
    pathname: string,
    expected: number | number[],
    init: {
      json?: unknown;
      body?: Uint8Array;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'x-forwarded-for': SECRETS.clientIp,
      ...init.headers,
    };
    let body: string | Uint8Array | undefined = init.body;
    if (init.json !== undefined) {
      body = JSON.stringify(init.json);
      headers['content-type'] = 'application/json';
    }
    const response = await handler(
      new Request(`${ORIGIN}${BASE}${pathname}`, {
        method,
        headers,
        redirect: 'manual',
        ...(body !== undefined ? { body } : {}),
      }),
    );
    steps.push([step, response.status]);
    const allowed = Array.isArray(expected) ? expected : [expected];
    if (!allowed.includes(response.status)) {
      const text = await response.text().catch(() => '');
      assert.fail(
        `${step}: ${method} ${pathname} → ${response.status} ${text}`,
      );
    }
    const location = response.headers.get('location');
    if (location) seen.add(location);
    return response;
  }

  async function callJson<T = Json>(
    step: string,
    method: string,
    pathname: string,
    expected: number | number[],
    init: Parameters<typeof call>[4] = {},
  ): Promise<T> {
    const response = await call(step, method, pathname, expected, init);
    const parsed = (await response.json()) as T;
    remember(parsed);
    return parsed;
  }

  async function drain(
    step: string,
    pathname: string,
    expected: number | number[],
    headers?: Record<string, string>,
  ) {
    const response = await call(
      step,
      'GET',
      pathname,
      expected,
      headers ? { headers } : {},
    );
    await response.arrayBuffer();
    return response;
  }

  /** Read a streaming response for `ms`, then cancel it. */
  async function readFor(response: Response, ms: number): Promise<string> {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), Math.max(deadline - Date.now(), 0)),
        ),
      ]);
      if (!chunk) break;
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    await reader.cancel().catch(() => undefined);
    return text;
  }

  async function chunked(
    step: string,
    bytes: Uint8Array,
    filename: string,
    mimeType: string,
    extra: Json = {},
  ): Promise<Json> {
    const created = await callJson<{
      id: string;
      partSize: number;
      partCount: number;
    }>(`${step}.create`, 'POST', '/uploads', 201, {
      json: { filename, mimeType, bytes: bytes.byteLength, ...extra },
    });
    for (let part = 1; part <= created.partCount; part += 1) {
      const start = (part - 1) * created.partSize;
      await callJson(
        `${step}.part`,
        'PUT',
        `/uploads/${created.id}/parts/${part}`,
        200,
        {
          body: bytes.subarray(start, start + created.partSize),
        },
      );
    }
    const done = await callJson<{ file: Json }>(
      `${step}.complete`,
      'POST',
      `/uploads/${created.id}/complete`,
      200,
      { json: {} },
    );
    return done.file;
  }

  const png = samplePng();
  const attrs = { [SECRETS.attrKey]: SECRETS.attrValue };

  // ---- Uploads: chunked (with attrs, idempotency key), direct, URL, text ----
  const image = await chunked(
    'upload.chunked',
    png,
    SECRETS.fileName,
    'image/png',
    {
      metadata: attrs,
      idempotencyKey: SECRETS.idempotencyKey,
    },
  );
  const imageId = image.id as string;
  await callJson('upload.get', 'GET', `/files/${imageId}`, 200);

  const aborted = await callJson<{ id: string }>(
    'upload.abort.create',
    'POST',
    '/uploads',
    201,
    {
      json: {
        filename: SECRETS.fileName,
        mimeType: 'image/png',
        bytes: png.byteLength,
      },
    },
  );
  await callJson('upload.read', 'GET', `/uploads/${aborted.id}`, 200);
  await callJson('upload.abort', 'POST', `/uploads/${aborted.id}/abort`, 200, {
    json: {},
  });

  const direct = await callJson<{
    uploadId: string;
    url: string;
    headers?: Record<string, string>;
  }>('upload.direct.create', 'POST', '/uploads/direct', 201, {
    json: {
      filename: SECRETS.directName,
      mimeType: 'image/png',
      bytes: png.byteLength,
      mode: 'single',
      attrs,
    },
  });
  const put = await fetch(direct.url, {
    method: 'PUT',
    ...(direct.headers ? { headers: direct.headers } : {}),
    body: png,
  });
  assert.equal(put.status, 200, await put.text());
  await callJson(
    'upload.direct.complete',
    'POST',
    `/uploads/direct/${direct.uploadId}/complete`,
    200,
    {
      json: {},
    },
  );

  const imported = await callJson<{ id: string }>(
    'upload.url',
    'POST',
    '/files/from-url',
    202,
    {
      json: {
        url: `${peers.url}/${SECRETS.importPathSecret}/pic.png?token=${SECRETS.importQuerySecret}`,
        attrs,
      },
    },
  );
  const failedImport = await callJson<{ id: string }>(
    'upload.url.missing',
    'POST',
    '/files/from-url',
    202,
    {
      json: { url: `${peers.url}/missing-${SECRETS.importPathSecret}.png` },
    },
  );

  const text = await callJson<{ id: string }>(
    'upload.text',
    'POST',
    '/files/text',
    201,
    {
      json: { text: SECRETS.textBody, name: SECRETS.textName, attrs },
    },
  );

  // Background URL imports finish before the trash flows touch storage.
  for (const id of [imported.id, failedImport.id]) {
    const started = Date.now();
    for (;;) {
      const record = await files.get(id, ctx).catch(() => undefined);
      const state = record?.processingState as string | undefined;
      if (
        record &&
        state !== 'pending' &&
        state !== 'queued' &&
        state !== 'processing'
      )
        break;
      assert.ok(Date.now() - started < 15_000, `URL import ${id} finished`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  // ---- Unknown request-supplied presets are rejected (and never recorded) ----
  const unknownPreset = { preset: SECRETS.presetName };
  await call('preset.upload', 'POST', '/uploads', [400, 422], {
    json: {
      filename: SECRETS.fileName,
      mimeType: 'image/png',
      bytes: png.byteLength,
      ...unknownPreset,
    },
  }).then((response) => response.arrayBuffer());
  await call('preset.direct', 'POST', '/uploads/direct', [400, 422], {
    json: {
      filename: SECRETS.fileName,
      mimeType: 'image/png',
      bytes: png.byteLength,
      ...unknownPreset,
    },
  }).then((response) => response.arrayBuffer());
  await call(
    'preset.transform',
    'POST',
    `/files/${imageId}/transform`,
    [400, 422],
    {
      json: unknownPreset,
    },
  ).then((response) => response.arrayBuffer());

  // ---- Library edits ----
  await callJson('attrs.patch', 'PATCH', `/files/${imageId}/attrs`, 200, {
    json: { attrs },
  });
  await callJson('attrs.replace', 'PUT', `/files/${imageId}/attrs`, 200, {
    json: { attrs },
  });
  await callJson('tags.add', 'POST', `/files/${imageId}/tags`, 200, {
    json: { tags: [{ tag: SECRETS.tagValue, category: 'subject' }] },
  });
  await callJson('tags.replace', 'PUT', `/files/${imageId}/tags`, 200, {
    json: { tags: [{ tag: SECRETS.tagValue }] },
  });
  await callJson('tags.remove', 'DELETE', `/files/${imageId}/tags`, 200, {
    json: { tags: [{ tag: SECRETS.tagValue }] },
  });
  await callJson('favorite', 'PUT', `/files/${imageId}/favorite`, 200, {
    json: { favorite: true },
  });
  await callJson(
    'library-hidden',
    'PUT',
    `/files/${imageId}/library-hidden`,
    200,
    { json: { hidden: false } },
  );
  await callJson(
    'list',
    'GET',
    `/files?filename=${encodeURIComponent(SECRETS.fileName)}&q=${encodeURIComponent(SECRETS.descriptionText)}&tags=${SECRETS.tagValue}`,
    200,
  );
  await callJson('batch', 'POST', '/files/batch', 200, {
    json: { fileIds: [imageId, text.id] },
  });
  await callJson('describe', 'POST', `/files/${imageId}/describe`, 202, {
    json: {},
  });
  await callJson('semantic-search', 'POST', '/files/semantic-search', 200, {
    json: { query: SECRETS.searchQuery },
  });

  // ---- Transforms and PDF tools (queued, run by the worker below) ----
  const resized = await callJson<{ jobId: string }>(
    'transform',
    'POST',
    `/files/${imageId}/transform`,
    202,
    {
      json: { operations: [{ op: 'image.resize', width: 1, height: 1 }] },
    },
  );
  const cancelled = await callJson<{ jobId: string }>(
    'transform.second',
    'POST',
    `/files/${imageId}/transform`,
    202,
    {
      json: { operations: [{ op: 'image.resize', width: 1, height: 1 }] },
    },
  );
  const pdfBytes = await samplePdf();
  const pdfA = await chunked(
    'upload.pdf',
    pdfBytes,
    'secret-a.pdf',
    'application/pdf',
  );
  const pdfB = await chunked(
    'upload.pdf',
    pdfBytes,
    'secret-b.pdf',
    'application/pdf',
  );
  await callJson('pdf.merge', 'POST', '/files/merge-pdf', 202, {
    json: { fileIds: [pdfA.id, pdfB.id] },
  });
  await callJson(
    'pdf.split',
    'POST',
    `/files/${pdfA.id as string}/split`,
    202,
    {
      json: { ranges: [[1], [2]] },
    },
  );
  // Page stills: the synthesized `pdf-stills` preset, rendered by Poppler
  // (`filevora.processing.poppler`) in the worker.
  await callJson(
    'pdf.pages',
    'POST',
    `/files/${pdfA.id as string}/transform`,
    202,
    {
      json: { operations: [{ op: 'pdf.pages', pages: [1] }] },
    },
  );
  // ---- Malware scanner: infected, and a scanner that throws ----
  for (const [step, marker] of [
    ['scan.infected', SECRETS.infectedMarker],
    ['scan.error', SECRETS.scanErrorMarker],
  ] as const) {
    // A PNG (an allowed type) with the marker appended.
    const tail = new TextEncoder().encode(`${SECRETS.textBody} ${marker}`);
    const bytes = new Uint8Array(png.byteLength + tail.byteLength);
    bytes.set(png);
    bytes.set(tail, png.byteLength);
    const created = await callJson<{ id: string }>(
      `${step}.create`,
      'POST',
      '/uploads',
      201,
      {
        json: {
          filename: SECRETS.fileName,
          mimeType: 'image/png',
          bytes: bytes.byteLength,
        },
      },
    );
    await callJson(
      `${step}.part`,
      'PUT',
      `/uploads/${created.id}/parts/1`,
      200,
      {
        body: bytes,
      },
    );
    // The completion answers 200 with the quarantined file and its code.
    const done = await callJson(
      `${step}.complete`,
      'POST',
      `/uploads/${created.id}/complete`,
      200,
      { json: {} },
    );
    assert.ok(
      JSON.stringify(done).includes(SCAN_CODE[step]),
      `${step}: ${JSON.stringify(done)}`,
    );
  }

  // ---- Jobs API: a failed job (bytes that sniff as PNG but do not decode) ----
  const broken = new Uint8Array(png.byteLength + 64);
  broken.set(png.subarray(0, 16));
  const brokenFile = await chunked(
    'upload.broken',
    broken,
    'secret-broken.png',
    'image/png',
  );
  const jobs = await callJson<{
    items: Array<{ id: string; state: string; fileId: string }>;
  }>('jobs.list', 'GET', `/jobs?fileId=${brokenFile.id as string}`, 200);
  const failedJob = jobs.items.find((job) => job.state === 'failed');
  assert.ok(
    failedJob,
    `a failed job for the broken file: ${JSON.stringify(jobs.items)}`,
  );
  await callJson('jobs.get', 'GET', `/jobs/${failedJob.id}`, 200);
  await callJson('jobs.retry', 'POST', `/jobs/${failedJob.id}/retry`, 200, {
    json: {},
  });
  await callJson('jobs.retry.bulk', 'POST', '/jobs/retry', 200, {
    json: { state: 'failed', dryRun: true },
  });
  await callJson(
    'jobs.cancel',
    'POST',
    `/jobs/${cancelled.jobId}/cancel`,
    200,
    { json: {} },
  );
  await callJson('jobs.get.queued', 'GET', `/jobs/${resized.jobId}`, 200);
  await callJson('reprocess', 'POST', `/files/${imageId}/reprocess`, 202, {
    json: {},
  });
  await callJson('progress', 'GET', `/files/${imageId}/progress`, 200, {
    headers: { accept: 'application/json' },
  });
  const progress = await call(
    'progress.sse',
    'GET',
    `/files/${imageId}/progress`,
    200,
    {
      headers: { accept: 'text/event-stream' },
    },
  );
  await readFor(progress, 300);

  // ---- Delivery: every kind ----
  await callJson('delivery', 'POST', `/files/${imageId}/delivery`, 200, {
    json: {},
  });
  // Second call: the Redis delivery cache answers.
  await callJson('delivery.cached', 'POST', `/files/${imageId}/delivery`, 200, {
    json: {},
  });
  await callJson('versions', 'GET', `/files/${imageId}/versions`, 200);
  const signed = await files.signUrl(
    imageId,
    { baseUrl: `${ORIGIN}${BASE}` },
    ctx,
  );
  remember(signed);
  await drain('content', pathOf(signed.url), 200);
  const proxy = await callJson<{ url: string }>(
    'proxy.sign',
    'POST',
    `/files/${imageId}/proxy`,
    200,
    { json: {} },
  );
  await drain('proxy', pathOf(proxy.url), 206, { range: 'bytes=0-9' });
  const ticket = await callJson<{ url: string }>(
    'ticket.sign',
    'POST',
    `/files/${imageId}/download-ticket`,
    200,
    {
      json: { filename: SECRETS.downloadName },
    },
  );
  await drain('ticket', pathOf(ticket.url), 200);
  await callJson('visibility', 'PUT', `/files/${imageId}/visibility`, 200, {
    json: { visibility: 'public' },
  });
  await drain('public', `/public/${imageId}/_original`, 200);
  const expired = signDeliveryToken(SECRETS.signingSecret, {
    fileId: imageId,
    version: 'original',
    exp: Math.floor(Date.now() / 1000) - 60,
    salt: '',
  });
  seen.add(expired);
  await drain('content.expired', `/content/${expired}`, 403);
  await drain(
    'content.garbage',
    `/content/${SECRETS.signingSecret}.garbage`,
    [400, 403, 404],
  );
  await callJson('revoke', 'POST', `/files/${imageId}/revoke-urls`, 200, {
    json: {},
  });
  await drain('content.revoked', pathOf(signed.url), [403, 404, 410]);

  // ---- HLS (FFmpeg) ----
  if (options.hls) {
    const video = await sampleMp4();
    const clip = await chunked(
      'upload.video',
      video,
      'secret-clip.mp4',
      'video/mp4',
      {
        preset: 'video-hls',
      },
    );
    const clipId = clip.id as string;
    const hlsUrl = await files.getHlsUrl(
      clipId,
      { baseUrl: `${ORIGIN}${BASE}` },
      ctx,
    );
    remember(hlsUrl);
    const master = await call('hls.master', 'GET', pathOf(hlsUrl.url), 200);
    const masterText = await master.text();
    const rendition = playlistUris(masterText)[0];
    assert.ok(rendition, 'master lists a rendition');
    const renditionUrl = new URL(rendition, hlsUrl.url).href;
    seen.add(renditionUrl);
    const media = await call('hls.rendition', 'GET', pathOf(renditionUrl), 200);
    const objects = playlistUris(await media.text());
    for (const uri of objects.slice(0, 2)) {
      const objectUrl = new URL(uri, renditionUrl).href;
      seen.add(objectUrl);
      await drain('hls.media', pathOf(objectUrl), [200, 206, 302]);
    }
    await callJson(
      'hls.visibility',
      'PUT',
      `/files/${clipId}/visibility`,
      200,
      {
        json: { visibility: 'public' },
      },
    );
    await drain('hls.public.redirect', `/public/${clipId}/hls`, 302);
    await drain('hls.public.master', `/public/${clipId}/hls/master.m3u8`, 200);
  }

  // ---- Trash and lifecycle ----
  const victims: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const made = await callJson<{ id: string }>(
      'trash.seed',
      'POST',
      '/files/text',
      201,
      {
        json: { text: `${SECRETS.textBody} ${i}`, name: SECRETS.textName },
      },
    );
    victims.push(made.id);
  }
  const [one, two, three, four] = victims as [string, string, string, string];
  await callJson('trash', 'POST', `/files/${one}/trash`, 200, { json: {} });
  await callJson('restore', 'POST', `/files/${one}/restore`, 200, { json: {} });
  await callJson('trash.again', 'POST', `/files/${one}/trash`, 200, {
    json: {},
  });
  await callJson('purge', 'POST', `/files/${one}/purge`, 200, { json: {} });
  await callJson('trash.many', 'POST', '/files/trash', 200, {
    json: { fileIds: [two, three] },
  });
  await callJson('restore.many', 'POST', '/files/restore', 200, {
    json: { fileIds: [three] },
  });
  await callJson('trash.empty', 'POST', '/trash/empty', 200, { json: {} });
  await callJson('delete', 'DELETE', `/files/${four}?permanent=true`, 200);
  remember(await files.purgeExpiredTrash({}, ctx));
  await callJson('retention', 'POST', '/retention/cleanup', 200, {
    json: { dryRun: true },
  });

  // ---- Usage ----
  await callJson('usage.fresh', 'GET', '/usage?fresh=true', 200);
  await callJson('usage', 'GET', '/usage', 200);
  remember(await files.getUsageAll(ctx, { fresh: true }));

  // ---- Events: list, long poll, SSE, replay ----
  const page = await callJson<{
    events: Array<{ id: string; createdAt: string }>;
  }>('events', 'GET', '/events?limit=1000', 200);
  const last = page.events.at(-1);
  assert.ok(last, 'events were written');
  const end = encodeEventCursor(last.createdAt, last.id);
  await callJson(
    'events.long-poll',
    'GET',
    `/events?after=${end}&types=file.restored&wait=1`,
    200,
  );
  const sse = await call('events.sse', 'GET', '/events/stream', 200, {
    headers: { accept: 'text/event-stream' },
  });
  remember(await readFor(sse, 1200));
  const firstEvent = page.events[0] as { id: string; createdAt: string };
  const first = encodeEventCursor(firstEvent.createdAt, firstEvent.id);
  const replay = await files.replayEvents(ctx, {
    to: `${peers.url}/${SECRETS.replayPathSecret}?k=${SECRETS.webhookSecret}`,
    after: first,
    secret: SECRETS.webhookSecret,
    limit: 5,
  });
  remember(replay);

  // ---- Quota: a request-time rejection, and a transform whose output the
  // worker rejects against the request's quota snapshot (mode `transform`) ----
  const usage = await files.getUsage(ctx, { fresh: true });
  stack.setQuota(usage.quota.usedBytes + png.byteLength);
  await call('quota.upload', 'POST', '/uploads', 429, {
    json: {
      filename: SECRETS.fileName,
      mimeType: 'image/png',
      bytes: png.byteLength * 4,
    },
  }).then((response) => response.arrayBuffer());
  await callJson(
    'quota.transform',
    'POST',
    `/files/${imageId}/transform`,
    202,
    {
      json: { operations: [{ op: 'image.resize', width: 256, height: 256 }] },
    },
  );
  stack.setQuota(undefined);

  // ---- Worker: queued transforms, PDF jobs, webhook deliveries, retention ----
  const worker = runWorker({
    maxIdleMs: 1500,
    options: workerConfigOptions(files.config),
  });
  // While the worker runs (its queue-depth gauge is registered only then).
  // A failing hook still waits for the worker, so nothing outlives the run.
  const during = options.duringWorker?.().catch((error: unknown) => error);
  await worker;
  const hookError = await during;
  if (hookError) throw hookError;
  await callJson('jobs.list.after', 'GET', '/jobs?limit=100', 200);
  assert.ok(peers.received.length > 0, 'webhooks were delivered');

  // ---- Collect ids and object keys from the database ----
  const sql = await openBackend(files.config);
  try {
    const assets = await sql.all<Record<string, unknown>>(
      'SELECT id, original_object_key, session_object_key FROM filevora_assets',
    );
    const versions = await sql.all<Record<string, unknown>>(
      'SELECT storage_key FROM filevora_asset_versions',
    );
    const jobRows = await sql.all<{ id: string }>(
      'SELECT id FROM filevora_jobs',
    );
    const eventRows = await sql.all<{ id: string }>(
      'SELECT id FROM filevora_events',
    );
    const objectKeys = [
      ...assets.flatMap((row) => [
        row.original_object_key,
        row.session_object_key,
      ]),
      ...versions.map((row) => row.storage_key),
    ].filter((key): key is string => typeof key === 'string' && key.length > 0);
    const keyPrefixes = [
      ...new Set(objectKeys.map((key) => key.split('/')[0] as string)),
    ].filter((prefix) => prefix.length >= 8);
    const all = [...seen];
    const urls = all.filter((value) => /^https?:\/\//.test(value));
    const tokens = new Set<string>();
    for (const url of urls) {
      const content = /\/content\/(?:hls\/)?([^/?#]+)/.exec(url);
      if (content?.[1]) tokens.add(decodeURIComponent(content[1]));
      const signature = /X-Amz-Signature=([^&]+)/.exec(url);
      if (signature?.[1]) tokens.add(signature[1]);
    }
    tokens.add(expired);
    return {
      steps,
      tokens: [...tokens],
      urls,
      objectKeys: [...new Set(objectKeys)],
      keyPrefixes,
      fileIds: assets.map((row) => String(row.id)),
      jobIds: jobRows.map((row) => row.id),
      eventIds: eventRows.map((row) => row.id),
      uploadIds: [aborted.id, direct.uploadId],
      echoed: Object.values(SECRETS).filter((secret) =>
        all.some((value) => value.includes(secret)),
      ),
      hls: options.hls === true,
    };
  } finally {
    await sql.close();
  }
}

/** URIs of a playlist (non-comment lines plus `EXT-X-MAP` init files). */
function playlistUris(text: string): string[] {
  const uris: string[] = [];
  for (const line of text.split('\n').map((value) => value.trim())) {
    if (!line) continue;
    if (line.startsWith('#')) {
      const map = /URI="([^"]+)"/.exec(line);
      if (map?.[1] && line.startsWith('#EXT-X-MAP')) uris.push(map[1]);
      continue;
    }
    uris.push(line);
  }
  return uris;
}
