import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { Parser, type ParsedManifest } from 'm3u8-parser';
import { createFilesHandler, handleNodeRequest } from '../dist/http/index.js';
import { hlsFilePrefix } from '../dist/hls/keys.js';
import { openBackend } from '../dist/metadata/backend.js';
import type { Sql } from '../dist/metadata/sqlite.js';
import { signHlsToken, verifyHlsToken } from '../dist/security/hls-token.js';
import {
  signDeliveryToken,
  verifyDeliveryToken,
} from '../dist/security/delivery.js';
import { openStorage } from '../dist/storage/stage.js';
import {
  createTestFiles,
  samplePng,
  uploadBytes,
  type TestFiles,
} from '../dist/testing/index.js';
import type { FileRecord, Principal } from '../dist/types/index.js';
import { webhookProgress } from '../dist/webhooks/payload.js';

const SLOW = { timeout: 240_000 };
const OLD_SECRET = 'filevora-test-signing-secret';
const NEW_SECRET = 'filevora-hls-delivery-primary-secret';
const HLS = { defaultRenditions: [360], segmentSeconds: 2 };
const MPEGURL = 'application/vnd.apple.mpegurl';

let root = '';
let available = false;
let land = '';

function ffmpeg(args: string[]): void {
  const result = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-y', ...args],
    { encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`ffmpeg failed: ${result.stderr}`);
}

before(() => {
  root = mkdtempSync(path.join(tmpdir(), 'filevora-hls-delivery-'));
  if (spawnSync('ffmpeg', ['-version']).status !== 0) return;
  if (spawnSync('ffprobe', ['-version']).status !== 0) return;
  land = path.join(root, 'land.mp4');
  ffmpeg([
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
    land,
  ]);
  available = true;
});

after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function skipWithoutFfmpeg(t: { skip: (message?: string) => void }): boolean {
  if (available) return false;
  t.skip('ffmpeg and ffprobe are not available');
  return true;
}

interface Served {
  h: TestFiles;
  server: Server;
  origin: string;
  sql: Sql;
  ctx: { principal: Principal };
  close(): Promise<void>;
}

async function serve(
  overrides: Parameters<typeof createTestFiles>[0] = {},
): Promise<Served> {
  const h = await createTestFiles({
    hls: HLS,
    defaults: { allowPublicFiles: true },
    signingSecrets: [NEW_SECRET, OLD_SECRET],
    ...overrides,
  });
  const handler = createFilesHandler({
    files: h.files,
    authenticate: async (request) => {
      const tenant = request.headers.get('x-tenant');
      return tenant ? { id: 'user-test', tenantId: tenant } : h.principal;
    },
    authorize: async () => true,
    policy: async () => ({}),
  });
  const server = createServer((req, res) => {
    handleNodeRequest(handler, req, res).catch(() => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;
  const sql = await openBackend(h.files.config);
  return {
    h,
    server,
    origin: `http://127.0.0.1:${port}`,
    sql,
    ctx: { principal: h.principal },
    async close() {
      await sql.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await h.close();
    },
  };
}

async function uploadVideo(
  h: TestFiles,
  principal: Principal = h.principal,
): Promise<FileRecord> {
  const body = new Uint8Array(readFileSync(land));
  const ctx = { principal };
  const session = await h.files.createUpload(
    {
      filename: 'land.mp4',
      mimeType: 'video/mp4',
      bytes: body.byteLength,
      preset: 'video-hls',
    },
    ctx,
  );
  for (let part = 1; part <= session.partCount; part += 1) {
    const start = (part - 1) * session.partSize;
    await h.files.writePart(
      session.id,
      part,
      body.subarray(start, start + session.partSize),
      ctx,
    );
  }
  const file = await h.files.completeUpload(session.id, {}, ctx);
  const info = await h.files.getHlsInfo(file.id, ctx);
  assert.ok(info.packageId);
  return file;
}

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

/** Sends the path byte for byte (fetch would normalize `..` and `%2e`). */
function raw(
  origin: string,
  rawPath: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<RawResponse> {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: url.hostname,
        port: url.port,
        path: rawPath,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function errorCode(response: Response | RawResponse): Promise<string> {
  const text =
    response instanceof Response
      ? await response.text()
      : response.body.toString('utf8');
  return (JSON.parse(text) as { code: string }).code;
}

function parse(text: string): ParsedManifest {
  const parser = new Parser();
  parser.push(text);
  parser.end();
  return parser.manifest;
}

/** Every object URL a player would fetch, starting from the master. */
async function crawl(masterUrl: string): Promise<{
  playlists: string[];
  media: string[];
}> {
  const master = await fetch(masterUrl);
  assert.equal(master.status, 200);
  const manifest = parse(await master.text());
  const playlists = [
    ...(manifest.playlists ?? []).map((p) => new URL(p.uri, masterUrl).href),
    ...Object.values(manifest.mediaGroups?.AUDIO ?? {}).flatMap((group) =>
      Object.values(group).flatMap((entry) =>
        entry.uri ? [new URL(entry.uri, masterUrl).href] : [],
      ),
    ),
  ];
  assert.ok(playlists.length >= 1);
  const media = new Set<string>();
  for (const url of playlists) {
    const response = await fetch(url);
    assert.equal(response.status, 200, url);
    const parsed = parse(await response.text());
    for (const segment of parsed.segments) {
      media.add(new URL(segment.uri, url).href);
      if (segment.map) media.add(new URL(segment.map.uri, url).href);
    }
  }
  return { playlists, media: [...media] };
}

async function lastAccessed(s: Served, fileId: string): Promise<unknown> {
  const row = await s.sql.get<{ last_accessed_at: string | null }>(
    'SELECT last_accessed_at FROM files WHERE id = ?',
    [fileId],
  );
  return row?.last_accessed_at ?? null;
}

async function hlsBytes(s: Served, fileId: string): Promise<number> {
  const row = await s.sql.get<{ bytes: number }>(
    "SELECT bytes FROM variants WHERE file_id = ? AND name = 'hls' AND status = 'ready'",
    [fileId],
  );
  return Number(row?.bytes ?? 0);
}

async function urlSalt(s: Served, fileId: string): Promise<string> {
  const row = await s.sql.get<{ url_salt: string | null }>(
    'SELECT url_salt FROM files WHERE id = ?',
    [fileId],
  );
  return row?.url_salt ?? '';
}

function tokenOf(url: string): string {
  const match = /\/content\/hls\/([^/]+)\/master\.m3u8$/.exec(url);
  assert.ok(match?.[1], `HLS token in ${url}`);
  return match[1];
}

test('HLS tokens are domain-separated from delivery tokens', () => {
  const claims = {
    fileId: 'file_a',
    packageId: 'hlp_a',
    exp: Math.floor(Date.now() / 1000) + 60,
    salt: 's',
    visibility: 'private' as const,
  };
  const token = signHlsToken(OLD_SECRET, claims);
  assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.deepEqual(verifyHlsToken(token, [NEW_SECRET, OLD_SECRET]), claims);
  assert.throws(
    () => verifyDeliveryToken(token, [OLD_SECRET]),
    (error: { code?: string }) => error.code === 'DELIVERY_BAD_SIGNATURE',
  );
  const codeOf = (input: string, secrets = [OLD_SECRET]) => {
    try {
      verifyHlsToken(input, secrets);
      return 'ok';
    } catch (error) {
      return (error as { code: string }).code;
    }
  };
  assert.equal(codeOf(token, [NEW_SECRET]), 'DELIVERY_BAD_SIGNATURE');
  assert.equal(codeOf('x'.repeat(1025)), 'DELIVERY_MALFORMED');
  assert.equal(codeOf(`${token}.x`), 'DELIVERY_MALFORMED');
  assert.equal(codeOf(token.replace('.', '%2E')), 'DELIVERY_MALFORMED');
  assert.equal(
    codeOf(signHlsToken(OLD_SECRET, { ...claims, exp: 1 })),
    'DELIVERY_EXPIRED',
  );
});

test('HLS token verification rejects forged, tampered, and incomplete payloads', () => {
  const exp = Math.floor(Date.now() / 1000) + 60;
  const claims = {
    fileId: 'file_a',
    packageId: 'hlp_a',
    exp,
    salt: 's',
    visibility: 'private' as const,
  };
  const codeOf = (input: string, secrets = [OLD_SECRET]) => {
    try {
      verifyHlsToken(input, secrets);
      return 'ok';
    } catch (error) {
      return (error as { code: string }).code;
    }
  };
  // A `/content/:token` delivery token for the same file never opens a package.
  const delivery = signDeliveryToken(OLD_SECRET, {
    fileId: 'file_a',
    version: 'hls',
    exp,
    salt: 's',
  });
  assert.equal(codeOf(delivery), 'DELIVERY_BAD_SIGNATURE');
  // No signing secret configured: nothing verifies.
  assert.equal(
    codeOf(signHlsToken(OLD_SECRET, claims), []),
    'DELIVERY_MALFORMED',
  );
  // Swapping in another payload (another package, a later expiry) breaks the MAC.
  const token = signHlsToken(OLD_SECRET, claims);
  const forged = signHlsToken(OLD_SECRET, {
    ...claims,
    packageId: 'hlp_b',
    exp: exp + 3600,
  });
  assert.equal(
    codeOf(`${forged.split('.')[0]}.${token.split('.')[1]}`),
    'DELIVERY_BAD_SIGNATURE',
  );
  // Payloads signed with the right key and domain, but not a v1 claim set.
  const signed = (body: string) => {
    const payload = Buffer.from(body).toString('base64url');
    const mac = createHmac('sha256', OLD_SECRET)
      .update(`filevora.hls.v1.${payload}`)
      .digest('base64url');
    return `${payload}.${mac}`;
  };
  assert.equal(codeOf(signed(JSON.stringify(claims))), 'DELIVERY_MALFORMED');
  const v1 = { v: 1, f: 'file_a', p: 'hlp_a', exp, s: 's', vis: 'private' };
  assert.equal(codeOf(signed(JSON.stringify(v1))), 'ok');
  for (const body of [
    'not json',
    '[1]',
    'null',
    JSON.stringify({ ...v1, v: 2 }),
    JSON.stringify({ ...v1, f: '' }),
    JSON.stringify({ ...v1, p: 7 }),
    JSON.stringify({ ...v1, s: null }),
    JSON.stringify({ ...v1, vis: 'internal' }),
    JSON.stringify({ ...v1, exp: String(exp) }),
  ]) {
    assert.equal(codeOf(signed(body)), 'DELIVERY_MALFORMED', body);
  }
});

test(
  'private HLS: master, playlists, redirects, headers, last_accessed_at, webhook URL',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const s = await serve();
    try {
      const file = await uploadVideo(s.h);
      await s.sql.run('UPDATE files SET last_accessed_at = NULL WHERE id = ?', [
        file.id,
      ]);
      const hls = await s.h.files.getHlsUrl(
        file.id,
        { baseUrl: s.origin },
        s.ctx,
      );
      assert.equal(hls.fileId, file.id);
      assert.match(hls.url, /\/content\/hls\/[A-Za-z0-9_.-]+\/master\.m3u8$/);
      assert.ok(hls.expiresAt);
      const ttl = (Date.parse(hls.expiresAt) - Date.now()) / 1000;
      assert.ok(ttl > 14_000 && ttl <= 14_400, `default TTL ${ttl}`);
      assert.equal(await lastAccessed(s, file.id), null, 'getHlsUrl only');

      // Playlists and segments do not touch last_accessed_at.
      const { playlists, media } = await crawl(hls.url);
      await s.sql.run('UPDATE files SET last_accessed_at = NULL WHERE id = ?', [
        file.id,
      ]);
      let total = 0;
      for (const url of playlists) {
        const response = await fetch(url);
        assert.equal(response.headers.get('content-type'), MPEGURL);
        assert.equal(
          response.headers.get('cache-control'),
          'private, max-age=5',
        );
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(response.headers.get('content-disposition'), null);
        total += (await response.arrayBuffer()).byteLength;
      }
      assert.ok(
        media.some((url) => url.endsWith('.mp4')),
        'init file',
      );
      for (const url of media) {
        const response = await fetch(url, { redirect: 'manual' });
        assert.equal(response.status, 302, url);
        assert.equal(
          response.headers.get('cache-control'),
          'private, max-age=240',
        );
        const location = response.headers.get('location') ?? '';
        assert.match(location, /X-Amz-Signature=/);
        await response.arrayBuffer();
        const object = await fetch(location);
        assert.equal(object.status, 200);
        assert.equal(
          object.headers.get('content-type'),
          url.endsWith('.mp4') ? 'video/mp4' : 'video/iso.segment',
        );
        total += (await object.arrayBuffer()).byteLength;
      }
      assert.equal(await lastAccessed(s, file.id), null, 'segments only');
      const master = await fetch(hls.url);
      assert.equal(master.headers.get('content-type'), MPEGURL);
      assert.equal(master.headers.get('cache-control'), 'private, max-age=5');
      total += (await master.arrayBuffer()).byteLength;
      assert.ok(await lastAccessed(s, file.id), 'master sets it');
      assert.equal(total, await hlsBytes(s, file.id), 'package bytes');

      // HEAD: headers, no body.
      const head = await raw(s.origin, new URL(hls.url).pathname, {
        method: 'HEAD',
      });
      assert.equal(head.status, 200);
      assert.equal(head.headers['content-type'], MPEGURL);
      assert.ok(Number(head.headers['content-length']) > 0);
      assert.equal(head.body.byteLength, 0);

      // getDeliveryUrls and the progress snapshot use the master URL.
      const delivery = await s.h.files.getDeliveryUrls(
        file.id,
        { baseUrl: s.origin },
        s.ctx,
      );
      const version = delivery.versions.hls;
      assert.ok(version);
      assert.match(version.url, /\/content\/hls\/[^/]+\/master\.m3u8$/);
      assert.equal(version.mimeType, MPEGURL);
      assert.equal(version.hls?.renditions[0]?.name, '360p');
      assert.equal(version.hls?.packageId, hls.packageId);
      assert.equal(delivery.info?.versions.hls?.url, version.url);
      assert.equal((await fetch(version.url)).status, 200);
      const snapshot = await s.h.files.processingSnapshot(file.id, s.ctx, {
        baseUrl: s.origin,
      });
      assert.match(
        snapshot.versions?.hls?.url ?? '',
        /\/content\/hls\/[^/]+\/master\.m3u8$/,
      );

      // getHlsInfo: metadata, no URL or key.
      const info = await s.h.files.getHlsInfo(file.id, s.ctx);
      assert.equal(info.bytes, await hlsBytes(s, file.id));
      assert.equal(info.segmentSeconds, 2);
      assert.ok(!JSON.stringify(info).includes('http'));
      assert.ok(!JSON.stringify(info).includes(file.id + '_hls'));

      // Webhook body: HLS master URL; the stored event keeps no URL.
      const body = await webhookProgress(s.sql, s.h.files.config, file.id);
      const webhookUrl = body.versions?.hls?.url ?? '';
      assert.match(webhookUrl, /\/content\/hls\/[^/]+\/master\.m3u8$/);
      const sameServer = `${s.origin}${new URL(webhookUrl).pathname}`;
      assert.equal((await fetch(sameServer)).status, 200);
      const events = await s.h.files.listEvents(s.ctx, { fileId: file.id });
      assert.ok(events.events.length > 0);
      assert.ok(!JSON.stringify(events).includes('http'), 'no URL in events');

      // A version token for `hls` on /content/:token is refused.
      const signed = await s.h.files.signUrl(
        file.id,
        { version: 'hls', baseUrl: s.origin },
        s.ctx,
      );
      const legacy = await fetch(signed.url);
      assert.equal(legacy.status, 403);
      const legacyBody = (await legacy.json()) as {
        code: string;
        message: string;
      };
      assert.equal(legacyBody.code, 'DELIVERY_NOT_FOUND');
      assert.match(legacyBody.message, /getHlsUrl/);
    } finally {
      await s.close();
    }
  },
);

test(
  'HLS proxy mode streams segments with Range and immutable caching',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const s = await serve({ hls: { ...HLS, segmentDelivery: 'proxy' } });
    try {
      const file = await uploadVideo(s.h);
      const hls = await s.h.files.getHlsUrl(
        file.id,
        { baseUrl: s.origin },
        s.ctx,
      );
      const { media } = await crawl(hls.url);
      const segment = media.find((url) => url.endsWith('.m4s'));
      const init = media.find((url) => url.endsWith('.mp4'));
      assert.ok(segment && init);
      const full = await fetch(segment, { redirect: 'manual' });
      assert.equal(full.status, 200);
      assert.equal(full.headers.get('content-type'), 'video/iso.segment');
      assert.equal(
        full.headers.get('cache-control'),
        'private, max-age=31536000, immutable',
      );
      assert.equal(full.headers.get('accept-ranges'), 'bytes');
      assert.equal(full.headers.get('content-disposition'), null);
      const bytes = Buffer.from(await full.arrayBuffer());
      assert.equal(Number(full.headers.get('content-length')), bytes.length);
      assert.ok(bytes.length > 100);

      const part = await fetch(segment, { headers: { range: 'bytes=0-99' } });
      assert.equal(part.status, 206);
      assert.equal(
        part.headers.get('content-range'),
        `bytes 0-99/${bytes.length}`,
      );
      const partBytes = Buffer.from(await part.arrayBuffer());
      assert.equal(partBytes.length, 100);
      assert.deepEqual(partBytes, bytes.subarray(0, 100));
      // Open-ended and over-long ranges clamp to the object; a start past
      // the end is refused like /content/:token.
      const tail = await fetch(segment, { headers: { range: 'bytes=100-' } });
      assert.equal(tail.status, 206);
      assert.equal(
        tail.headers.get('content-range'),
        `bytes 100-${bytes.length - 1}/${bytes.length}`,
      );
      assert.deepEqual(
        Buffer.from(await tail.arrayBuffer()),
        bytes.subarray(100),
      );
      const over = await fetch(segment, {
        headers: { range: `bytes=10-${bytes.length + 500}` },
      });
      assert.equal(over.status, 206);
      assert.equal(
        Number(over.headers.get('content-length')),
        bytes.length - 10,
      );
      await over.arrayBuffer();
      const beyond = await fetch(segment, {
        headers: { range: `bytes=${bytes.length}-` },
      });
      // Same code and status as /content/:token (catalog: INVALID_CONFIG).
      assert.notEqual(beyond.status, 206);
      assert.equal(await errorCode(beyond), 'INVALID_CONFIG');
      // Playlists ignore Range and are sent whole.
      const rangedPlaylist = await fetch(hls.url, {
        headers: { range: 'bytes=0-9' },
      });
      assert.equal(rangedPlaylist.status, 200);
      assert.ok((await rangedPlaylist.arrayBuffer()).byteLength > 10);
      // HEAD on a proxied segment: headers only.
      const headSegment = await raw(s.origin, new URL(segment).pathname, {
        method: 'HEAD',
      });
      assert.equal(headSegment.status, 200);
      assert.equal(Number(headSegment.headers['content-length']), bytes.length);
      assert.equal(headSegment.body.byteLength, 0);

      const initResponse = await fetch(init);
      assert.equal(initResponse.status, 200);
      assert.equal(initResponse.headers.get('content-type'), 'video/mp4');
      await initResponse.arrayBuffer();

      // Public file in proxy mode: `public` caching.
      await s.h.files.setVisibility(file.id, 'public', s.ctx);
      const publicSegment = `${s.origin}/public/${file.id}/hls/${new URL(segment).pathname.split('/').slice(-2).join('/')}`;
      const pub = await fetch(publicSegment);
      assert.equal(pub.status, 200);
      // The public path has no package id, so a reprocess changes the bytes
      // behind it: short shared caching, never immutable.
      assert.equal(pub.headers.get('cache-control'), 'public, max-age=60');
      await pub.arrayBuffer();
    } finally {
      await s.close();
    }
  },
);

test(
  'HLS sub-path allowlist, token checks, and tenant isolation',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const s = await serve();
    try {
      const file = await uploadVideo(s.h);
      const hls = await s.h.files.getHlsUrl(
        file.id,
        { baseUrl: s.origin },
        s.ctx,
      );
      const token = tokenOf(hls.url);
      const base = `/content/hls/${token}`;
      for (const sub of [
        '../master.m3u8',
        '%2e%2e/x',
        '%2e%2e/master.m3u8',
        '360p%2Fseg_00000.m4s',
        '360p%2fseg_00000.m4s',
        '360p/seg_0.m4s',
        '360p/evil.js',
        'master.m3u8?x',
        '360p//index.m3u8',
        'master.m3u8/',
        '1080p/index.m3u8',
      ]) {
        const response = await raw(s.origin, `${base}/${sub}`);
        assert.equal(response.status, 403, sub);
        assert.equal(await errorCode(response), 'DELIVERY_NOT_FOUND', sub);
      }
      const publicBad = await raw(s.origin, `/public/${file.id}/hls/x.js`);
      assert.equal(await errorCode(publicBad), 'DELIVERY_NOT_FOUND');

      // Tampered payload.
      const [payload = '', mac = ''] = token.split('.');
      const claims = JSON.parse(
        Buffer.from(payload, 'base64url').toString('utf8'),
      ) as Record<string, unknown>;
      const tampered = `${Buffer.from(
        JSON.stringify({ ...claims, exp: Number(claims.exp) + 3600 }),
      ).toString('base64url')}.${mac}`;
      assert.equal(
        await errorCode(
          await fetch(`${s.origin}/content/hls/${tampered}/master.m3u8`),
        ),
        'DELIVERY_BAD_SIGNATURE',
      );
      // Expired (signed directly with a past exp).
      const salt = await urlSalt(s, file.id);
      const expired = signHlsToken(NEW_SECRET, {
        fileId: file.id,
        packageId: hls.packageId,
        exp: Math.floor(Date.now() / 1000) - 10,
        salt,
        visibility: 'private',
      });
      assert.equal(
        await errorCode(
          await fetch(`${s.origin}/content/hls/${expired}/master.m3u8`),
        ),
        'DELIVERY_EXPIRED',
      );
      // Rotation: a token from the old secret (still configured) works.
      const rotated = signHlsToken(OLD_SECRET, {
        fileId: file.id,
        packageId: hls.packageId,
        exp: Math.floor(Date.now() / 1000) + 600,
        salt,
        visibility: 'private',
      });
      const rotatedResponse = await fetch(
        `${s.origin}/content/hls/${rotated}/master.m3u8`,
      );
      assert.equal(rotatedResponse.status, 200);
      await rotatedResponse.arrayBuffer();
      const unknown = signHlsToken('another-secret', {
        fileId: file.id,
        packageId: hls.packageId,
        exp: Math.floor(Date.now() / 1000) + 600,
        salt,
        visibility: 'private',
      });
      assert.equal(
        await errorCode(
          await fetch(`${s.origin}/content/hls/${unknown}/master.m3u8`),
        ),
        'DELIVERY_BAD_SIGNATURE',
      );
      // A normal delivery token in the HLS path, and an HLS token at /content/:token.
      const signed = await s.h.files.signUrl(
        file.id,
        { baseUrl: s.origin },
        s.ctx,
      );
      const deliveryToken = new URL(signed.url).pathname.split('/').pop();
      assert.equal(
        await errorCode(
          await fetch(`${s.origin}/content/hls/${deliveryToken}/master.m3u8`),
        ),
        'DELIVERY_BAD_SIGNATURE',
      );
      assert.equal(
        await errorCode(await fetch(`${s.origin}/content/${token}`)),
        'DELIVERY_BAD_SIGNATURE',
      );

      // Tenant isolation: tenant B cannot mint a URL for A's file, and a
      // token naming B's file with A's package (or the reverse) is refused.
      const other = { id: 'user-b', tenantId: 'tenant-b' };
      await assert.rejects(
        s.h.files.getHlsUrl(file.id, {}, { principal: other }),
        (error: { code?: string }) =>
          error.code === 'NOT_FOUND' || error.code === 'FILE_NOT_FOUND',
      );
      const fileB = await uploadVideo(s.h, other);
      const hlsB = await s.h.files.getHlsUrl(
        fileB.id,
        { baseUrl: s.origin },
        { principal: other },
      );
      const crossed = signHlsToken(NEW_SECRET, {
        fileId: fileB.id,
        packageId: hls.packageId,
        exp: Math.floor(Date.now() / 1000) + 600,
        salt: await urlSalt(s, fileB.id),
        visibility: 'private',
      });
      assert.equal(
        await errorCode(
          await fetch(`${s.origin}/content/hls/${crossed}/master.m3u8`),
        ),
        'DELIVERY_REVOKED',
      );
      const crossedBack = signHlsToken(NEW_SECRET, {
        fileId: file.id,
        packageId: hlsB.packageId,
        exp: Math.floor(Date.now() / 1000) + 600,
        salt,
        visibility: 'private',
      });
      assert.equal(
        await errorCode(
          await fetch(`${s.origin}/content/hls/${crossedBack}/master.m3u8`),
        ),
        'DELIVERY_REVOKED',
      );
      const okB = await fetch(hlsB.url);
      assert.equal(okB.status, 200);
      await okB.arrayBuffer();

      // TTL bounds reuse the delivery TTL error.
      await assert.rejects(
        s.h.files.getHlsUrl(file.id, { expiresIn: 10 }, s.ctx),
        (error: { code?: string }) => error.code === 'INVALID_CONFIG',
      );
      const short = await s.h.files.getHlsUrl(
        file.id,
        { expiresIn: 30, baseUrl: s.origin },
        s.ctx,
      );
      assert.ok(Date.parse(short.expiresAt ?? '') - Date.now() <= 30_000);
      // A file without HLS.
      await assert.rejects(
        s.h.files.getHlsInfo('file_missing', s.ctx),
        (error: { code?: string }) =>
          error.code === 'NOT_FOUND' || error.code === 'FILE_NOT_FOUND',
      );
      // Other methods on the HLS path keep the old behaviour (no HLS handling).
      const post = await raw(s.origin, `${base}/master.m3u8`, {
        method: 'POST',
      });
      assert.notEqual(post.status, 200);
    } finally {
      await s.close();
    }
  },
);

test(
  'HLS invalidation: revoke, trash/restore, visibility, reprocess, purge',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const s = await serve();
    try {
      const file = await uploadVideo(s.h);
      const first = await s.h.files.getHlsUrl(
        file.id,
        { baseUrl: s.origin },
        s.ctx,
      );
      const media = `${first.url.replace(/master\.m3u8$/, '')}360p/index.m3u8`;
      assert.equal((await fetch(media)).status, 200);

      await s.h.files.revokeUrls(file.id, s.ctx);
      const revoked = await fetch(first.url);
      assert.equal(revoked.status, 403);
      assert.equal(await errorCode(revoked), 'DELIVERY_REVOKED');
      assert.equal(await errorCode(await fetch(media)), 'DELIVERY_REVOKED');

      // Trash: same code as /content/:token for a trashed file.
      const second = await s.h.files.getHlsUrl(
        file.id,
        { baseUrl: s.origin },
        s.ctx,
      );
      const content = await s.h.files.signUrl(
        file.id,
        { baseUrl: s.origin },
        s.ctx,
      );
      await s.h.files.trash(file.id, s.ctx);
      const trashedContent = await fetch(content.url);
      const trashedHls = await fetch(second.url);
      assert.equal(trashedHls.status, trashedContent.status);
      assert.equal(
        await errorCode(trashedHls),
        await errorCode(trashedContent),
      );
      await s.h.files.restore(file.id, s.ctx);
      assert.equal(
        await errorCode(await fetch(second.url)),
        'DELIVERY_REVOKED',
      );
      const third = await s.h.files.getHlsUrl(
        file.id,
        { baseUrl: s.origin },
        s.ctx,
      );
      assert.equal((await fetch(third.url)).status, 200);

      // Visibility: private token revoked, public path works; and back.
      await s.h.files.setVisibility(file.id, 'public', s.ctx);
      assert.equal(await errorCode(await fetch(third.url)), 'DELIVERY_REVOKED');
      const pub = await s.h.files.getHlsUrl(
        file.id,
        { baseUrl: s.origin },
        s.ctx,
      );
      assert.equal(pub.url, `${s.origin}/public/${file.id}/hls/master.m3u8`);
      assert.equal(pub.expiresAt, null);
      const pubMaster = await fetch(pub.url);
      assert.equal(pubMaster.status, 200);
      assert.equal(
        pubMaster.headers.get('cache-control'),
        'public, max-age=60',
      );
      assert.equal(pubMaster.headers.get('content-type'), MPEGURL);
      const { media: pubMedia } = await crawl(pub.url);
      const pubSegment = await fetch(pubMedia[0] ?? '', { redirect: 'manual' });
      assert.equal(pubSegment.status, 302);
      assert.equal(
        pubSegment.headers.get('cache-control'),
        'public, max-age=60',
      );
      await pubSegment.arrayBuffer();
      const redirect = await fetch(`${s.origin}/public/${file.id}/hls`, {
        redirect: 'manual',
      });
      assert.equal(redirect.status, 302);
      assert.equal(redirect.headers.get('location'), 'hls/master.m3u8');
      const followed = await fetch(`${s.origin}/public/${file.id}/hls`);
      assert.equal(followed.status, 200);
      assert.equal(followed.url, pub.url);
      await followed.arrayBuffer();
      const delivery = await s.h.files.getDeliveryUrls(
        file.id,
        { baseUrl: s.origin },
        s.ctx,
      );
      assert.equal(delivery.versions.hls?.url, pub.url);

      await s.h.files.setVisibility(file.id, 'private', s.ctx);
      const privateAgain = await fetch(pub.url);
      assert.equal(privateAgain.status, 403);
      assert.equal(await errorCode(privateAgain), 'DELIVERY_PRIVATE');
      const privateRedirect = await fetch(`${s.origin}/public/${file.id}/hls`, {
        redirect: 'manual',
      });
      assert.equal(privateRedirect.status, 403);
      assert.equal(await errorCode(privateRedirect), 'DELIVERY_PRIVATE');

      // A new package revokes tokens for the old one.
      const fourth = await s.h.files.getHlsUrl(
        file.id,
        { baseUrl: s.origin },
        s.ctx,
      );
      await s.h.files.transform(
        file.id,
        {
          operations: [
            { op: 'video.hls', renditions: [360], segmentSeconds: 2 },
          ],
        },
        s.ctx,
      );
      const info = await s.h.files.getHlsInfo(file.id, s.ctx);
      assert.notEqual(info.packageId, fourth.packageId);
      const replaced = await fetch(fourth.url);
      assert.equal(await errorCode(replaced), 'DELIVERY_REVOKED');
      const fifth = await s.h.files.getHlsUrl(
        file.id,
        { baseUrl: s.origin },
        s.ctx,
      );
      assert.equal(fifth.packageId, info.packageId);
      const { media: fresh } = await crawl(fifth.url);
      assert.ok(fresh.length > 0);
      const viaDelivery = await s.h.files.getDeliveryUrls(
        file.id,
        { baseUrl: s.origin },
        s.ctx,
      );
      assert.equal(viaDelivery.versions.hls?.hls?.packageId, info.packageId);

      // Purge: not found, and no package objects left.
      await s.h.files.delete(file.id, s.ctx, { permanent: true });
      assert.equal(
        await errorCode(await fetch(fifth.url)),
        'DELIVERY_NOT_FOUND',
      );
      const storage = await openStorage(s.h.files.config.storage);
      try {
        assert.deepEqual(
          await storage.list(hlsFilePrefix(file.tenantId, file.id)),
          [],
        );
      } finally {
        await storage.close?.();
      }
    } finally {
      await s.close();
    }
  },
);

test('a pre-1.4 custom version named hls keeps its /public, /content, and webhook URLs', async () => {
  const s = await serve();
  try {
    const file = await uploadBytes(s.h, samplePng(), 'dot.png', 'image/png');
    const row = await s.sql.get<{ original_object_key: string; bytes: number }>(
      'SELECT original_object_key, bytes FROM files WHERE id = ?',
      [file.id],
    );
    assert.ok(row);
    await s.sql.run(
      `INSERT INTO variants (id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, checksum, status, created_at)
       VALUES (?, ?, 'hls', 'legacy', 1, ?, 'image/png', ?, 'x', 'ready', ?)`,
      [
        'var_legacy_hls',
        file.id,
        row.original_object_key,
        row.bytes,
        new Date().toISOString(),
      ],
    );
    // /content/:token for the version still streams it.
    const signed = await s.h.files.signUrl(
      file.id,
      { version: 'hls', baseUrl: s.origin },
      s.ctx,
    );
    const content = await fetch(signed.url);
    assert.equal(content.status, 200);
    assert.equal(content.headers.get('content-type'), 'image/png');
    await content.arrayBuffer();
    // Webhook body keeps the /content/{token} URL.
    const body = await webhookProgress(s.sql, s.h.files.config, file.id);
    assert.match(body.versions?.hls?.url ?? '', /\/content\/(?!hls\/)/);
    // No HLS package: getHlsUrl and the package routes refuse.
    await assert.rejects(
      s.h.files.getHlsUrl(file.id, {}, s.ctx),
      (error: { code?: string }) => error.code === 'NOT_FOUND',
    );
    await s.h.files.setVisibility(file.id, 'public', s.ctx);
    // `/public/{id}/hls` is the old version route, not a redirect.
    const legacy = await fetch(`${s.origin}/public/${file.id}/hls`, {
      redirect: 'manual',
    });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await legacy.arrayBuffer()).byteLength, row.bytes);
    const delivery = await s.h.files.getDeliveryUrls(
      file.id,
      { baseUrl: s.origin },
      s.ctx,
    );
    assert.equal(
      delivery.versions.hls?.url,
      `${s.origin}/public/${file.id}/hls`,
    );
    assert.equal(delivery.versions.hls?.hls, undefined);
    const pkg = await fetch(`${s.origin}/public/${file.id}/hls/master.m3u8`);
    assert.equal(await errorCode(pkg), 'DELIVERY_NOT_FOUND');
  } finally {
    await s.close();
  }
});

test(
  'HLS on MinIO: presigned redirects serve every object with its content type',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const endpoint = process.env.FILEVORA_S3_ENDPOINT;
    if (!endpoint) {
      t.skip('FILEVORA_S3_ENDPOINT is not set');
      return;
    }
    const region = process.env.FILEVORA_S3_REGION ?? 'us-east-1';
    const accessKeyId = process.env.FILEVORA_S3_ACCESS_KEY_ID ?? 'local';
    const secretAccessKey =
      process.env.FILEVORA_S3_SECRET_ACCESS_KEY ?? 'localpassword';
    const bucket = process.env.FILEVORA_S3_BUCKET ?? 'filevora-ci';
    const client = new S3Client({
      region,
      endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
    });
    await client
      .send(new CreateBucketCommand({ Bucket: bucket }))
      .catch(() => undefined);
    client.destroy();
    const s = await serve({
      storage: {
        s3: { endpoint, bucket, region, accessKeyId, secretAccessKey },
      },
    } as Parameters<typeof createTestFiles>[0]);
    try {
      const file = await uploadVideo(s.h);
      const hls = await s.h.files.getHlsUrl(
        file.id,
        { baseUrl: s.origin },
        s.ctx,
      );
      const { playlists, media } = await crawl(hls.url);
      let total = 0;
      for (const url of [hls.url, ...playlists]) {
        total += (await (await fetch(url)).arrayBuffer()).byteLength;
      }
      for (const url of media) {
        const response = await fetch(url, { redirect: 'manual' });
        assert.equal(response.status, 302);
        const object = await fetch(response.headers.get('location') ?? '');
        assert.equal(object.status, 200, url);
        assert.equal(
          object.headers.get('content-type'),
          url.endsWith('.mp4') ? 'video/mp4' : 'video/iso.segment',
        );
        total += (await object.arrayBuffer()).byteLength;
      }
      assert.equal(total, await hlsBytes(s, file.id));
      await s.h.files.delete(file.id, s.ctx, { permanent: true });
    } finally {
      await s.close();
    }
  },
);
