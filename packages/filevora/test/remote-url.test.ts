import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createUploadClient } from '../dist/client/index.js';
import { FileSdkError } from '../dist/errors/error.js';
import { createFilesHandler } from '../dist/http/index.js';
import { pinnedLookup } from '../dist/remote/download.js';
import { checkRemoteUrl, type RemotePolicy } from '../dist/remote/policy.js';
import { blockReason, decodeIPv4Hostname } from '../dist/remote/address.js';
import type { Files } from '../dist/server/index.js';
import { openStorage } from '../dist/storage/stage.js';
import { startLocalStack } from './local-stack.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const policy: RemotePolicy = {
  maxBytes: 1024 * 1024,
  connectTimeoutMs: 1000,
  timeoutMs: 5000,
  maxRedirects: 2,
  allowedPorts: [80, 443],
  allowPrivate: false,
  allowHosts: [],
  denyHosts: [],
};

function codeOf(error: unknown): string {
  assert.ok(error instanceof FileSdkError);
  return error.code;
}

test('pinned lookup answers Node when it asks for every address', () => {
  const lookup = pinnedLookup('1.2.3.4');
  lookup('example.com', { all: true }, (error, address) => {
    assert.equal(error, null);
    assert.deepEqual(address, [{ address: '1.2.3.4', family: 4 }]);
  });
  lookup('example.com', {}, (error, address, family) => {
    assert.equal(error, null);
    assert.equal(address, '1.2.3.4');
    assert.equal(family, 4);
  });
});

test('remote URL policy rejects schemes, credentials, ports, and unsafe addresses', async () => {
  assert.equal(decodeIPv4Hostname('2130706433'), '127.0.0.1');
  assert.equal(decodeIPv4Hostname('0x7f000001'), '127.0.0.1');
  assert.equal(decodeIPv4Hostname('0177.0.0.1'), '127.0.0.1');
  assert.equal(decodeIPv4Hostname('127.1'), '127.0.0.1');
  assert.equal(blockReason('127.0.0.1'), 'loopback');
  assert.equal(blockReason('10.0.0.5'), 'private');
  assert.equal(blockReason('192.168.1.20'), 'private');
  assert.equal(blockReason('169.254.169.254'), 'metadata');
  assert.equal(blockReason('::1'), 'loopback');
  assert.equal(blockReason('::ffff:127.0.0.1'), 'loopback');
  assert.equal(blockReason('::ffff:7f00:1'), 'loopback');
  assert.equal(blockReason('224.0.0.1'), 'multicast');
  assert.equal(blockReason('8.8.8.8'), null);

  // 1.6.0: special-purpose ranges and IPv6 forms that carry an IPv4 address.
  for (const [address, reason] of [
    ['0.0.0.0', 'unspecified'],
    ['100.64.0.1', 'private'],
    ['100.127.255.254', 'private'],
    ['198.18.0.1', 'private'],
    ['198.19.255.254', 'private'],
    ['192.0.0.192', 'metadata'],
    ['168.63.129.16', 'metadata'],
    ['192.0.0.8', 'reserved'],
    ['192.0.2.10', 'reserved'],
    ['198.51.100.10', 'reserved'],
    ['203.0.113.10', 'reserved'],
    ['192.88.99.1', 'reserved'],
    ['255.255.255.255', 'reserved'],
    // IPv4-translated (SIIT), dotted and hex.
    ['::ffff:0:127.0.0.1', 'loopback'],
    ['::ffff:0:7f00:1', 'loopback'],
    ['::ffff:0:a9fe:a9fe', 'metadata'],
    // Deprecated IPv4-compatible ::/96.
    ['::127.0.0.1', 'reserved'],
    ['::7f00:1', 'reserved'],
    ['::808:808', 'reserved'],
    // NAT64 (well-known and local-use prefixes).
    ['64:ff9b::7f00:1', 'loopback'],
    ['64:ff9b::127.0.0.1', 'loopback'],
    ['64:ff9b::a00:5', 'private'],
    ['64:ff9b::a9fe:a9fe', 'metadata'],
    ['64:ff9b:1::808:808', 'reserved'],
    // 6to4 with a private embedded address.
    ['2002:7f00:1::', 'loopback'],
    ['2002:a9fe:a9fe::1', 'metadata'],
    ['2002:c0a8:101::1', 'private'],
    // Teredo, documentation, discard-only.
    ['2001:0:4136:e378:8000:63bf:3fff:fdd2', 'reserved'],
    ['2001:db8::1', 'reserved'],
    ['3fff::1', 'reserved'],
    ['100::1', 'reserved'],
    // Site-local (deprecated), unique-local, link-local with a zone, metadata.
    ['fec0::1', 'private'],
    ['fc00::1', 'private'],
    ['fdff:ffff::1', 'private'],
    ['fe80::1%en0', 'link-local'],
    ['fd00:ec2::254', 'metadata'],
    ['ff02::1', 'multicast'],
  ] as const) {
    assert.equal(blockReason(address), reason, address);
  }
  // Public IPv4 behind NAT64 / 6to4, and plain public IPv6, stay allowed.
  for (const address of [
    '64:ff9b::808:808',
    '2002:808:808::1',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
    '198.20.0.1',
    '192.0.1.1',
  ]) {
    assert.equal(blockReason(address), null, address);
  }

  await assert.rejects(
    () => checkRemoteUrl('file:///etc/passwd', policy),
    (error: unknown) => codeOf(error) === 'REMOTE_URL_SCHEME',
  );
  await assert.rejects(
    () => checkRemoteUrl('http://user:secret@example.com/a', policy),
    (error: unknown) => codeOf(error) === 'REMOTE_URL_CREDENTIALS',
  );
  for (const url of [
    'http://user:@example.com/a',
    'http://:secret@example.com/a',
  ]) {
    await assert.rejects(
      () => checkRemoteUrl(url, policy),
      (error: unknown) => codeOf(error) === 'REMOTE_URL_CREDENTIALS',
      url,
    );
  }
  // An IPv6 zone is not valid in a URL.
  await assert.rejects(
    () => checkRemoteUrl('http://[fe80::1%25en0]/a', policy),
    (error: unknown) => codeOf(error) === 'REMOTE_URL_SCHEME',
  );
  await assert.rejects(
    () => checkRemoteUrl('http://8.8.8.8:8080/a', policy),
    (error: unknown) => codeOf(error) === 'REMOTE_URL_PORT',
  );
  for (const url of [
    'http://127.0.0.1/a',
    'http://2130706433/a',
    'http://0x7f000001/a',
    'http://0177.0.0.1/a',
    'http://10.0.0.5/a',
    'http://192.168.0.1/a',
    'http://[::1]/a',
    'http://[::ffff:127.0.0.1]/a',
    'http://169.254.169.254/latest',
    'http://metadata.google.internal/computeMetadata/v1/',
    // 1.6.0: parser normalizations and special ranges.
    'http://0.0.0.0/a',
    'http://127.1/a',
    'http://0x7f.1/a',
    'HTTP://127.0.0.1/a',
    'http://127.0.0.1\t/a',
    'http://localhost./a',
    'http://ⓛⓞⓒⓐⓛⓗⓞⓢⓣ/a',
    'http://１２７.０.０.１/a',
    'http://[::7f00:1]/a',
    'http://[::ffff:0:7f00:1]/a',
    'http://[64:ff9b::a9fe:a9fe]/a',
    'http://[2002:7f00:1::]/a',
    'http://[fec0::1]/a',
    'http://[fc00::1]/a',
    'http://100.64.0.1/a',
    'http://198.18.0.1/a',
    'http://192.0.0.192/opc/v2/instance/',
    'http://168.63.129.16/machine',
  ]) {
    await assert.rejects(
      () => checkRemoteUrl(url, policy),
      (error: unknown) => codeOf(error) === 'REMOTE_URL_BLOCKED',
      url,
    );
  }
  await assert.rejects(
    () =>
      checkRemoteUrl(
        'http://10.0.0.5/a',
        { ...policy, allowPrivate: true },
        'redirect',
      ),
    (error: unknown) => codeOf(error) === 'REMOTE_URL_BLOCKED',
  );
  await checkRemoteUrl('http://127.0.0.1/a', { ...policy, allowPrivate: true });
  await checkRemoteUrl('http://198.18.0.1/a', {
    ...policy,
    allowPrivate: true,
  });
  // allowPrivate never opens reserved or metadata addresses.
  for (const url of [
    'http://[::7f00:1]/a',
    'http://192.0.0.192/a',
    'http://192.0.2.1/a',
    'http://[64:ff9b::a9fe:a9fe]/a',
  ]) {
    await assert.rejects(
      () => checkRemoteUrl(url, { ...policy, allowPrivate: true }),
      (error: unknown) => codeOf(error) === 'REMOTE_URL_BLOCKED',
      url,
    );
  }
  await assert.rejects(
    () =>
      checkRemoteUrl('http://169.254.169.254/latest', {
        ...policy,
        allowPrivate: true,
      }),
    (error: unknown) => codeOf(error) === 'REMOTE_URL_BLOCKED',
  );
  await assert.rejects(
    () =>
      checkRemoteUrl('http://8.8.8.8/a', {
        ...policy,
        denyHosts: ['8.8.8.8'],
      }),
    (error: unknown) => codeOf(error) === 'REMOTE_URL_HOST',
  );
  await assert.rejects(
    () =>
      checkRemoteUrl('http://1.1.1.1/a', {
        ...policy,
        allowHosts: ['8.8.8.8'],
      }),
    (error: unknown) => codeOf(error) === 'REMOTE_URL_HOST',
  );
  const checked = await checkRemoteUrl('https://1.1.1.1/file.png', policy);
  assert.equal(checked.address, '1.1.1.1');
  assert.equal(checked.port, 443);
});

test('a remote URL becomes an asset and unsafe downloads fail', async () => {
  // createFromUrl returns before the download finishes. Hold the rest of the
  // first /dot.png body until the test has seen the `uploading` record, so a
  // fast download cannot finish first. Once released, later requests
  // (the stored stack below) are not held.
  let releaseDot: () => void = () => undefined;
  const dotHeld = new Promise<void>((resolve) => {
    releaseDot = resolve;
  });
  const server = http.createServer((req, res) => {
    const pathname = req.url ?? '/';
    if (pathname.startsWith('/redirect')) {
      res.writeHead(302, { location: 'http://10.0.0.5/secret' });
      res.end();
      return;
    }
    if (pathname.startsWith('/huge')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.alloc(200, 1));
      return;
    }
    if (pathname.startsWith('/text')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end('this is not a png file at all');
      return;
    }
    if (pathname.startsWith('/hang')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return;
    }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(PNG.length),
    });
    res.write(PNG.subarray(0, 8));
    const finish = () => setTimeout(() => res.end(PNG.subarray(8)), 120);
    if (pathname.startsWith('/dot')) void dotHeld.then(finish);
    else finish();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-remote-'));
  const storedDir = mkdtempSync(path.join(tmpdir(), 'filevora-remote-db-'));
  // The whole-download timeout must outlast the held /dot.png body: under a
  // loaded full suite, createFromUrl can take seconds to return, and a 2 s
  // timeout then expired the held download before the `uploading` assertion
  // (seen as uploadState 'expired'). REMOTE_URL_TIMEOUT itself is asserted
  // below with its own 300 ms stack.
  const remoteBase = {
    allowPrivate: true,
    allowedPorts: [port, 80, 443],
    connectTimeoutMs: 500,
    timeoutMs: 30_000,
    maxRedirects: 2,
  };
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    remote: { ...remoteBase, maxBytes: 1024 * 1024 },
  });
  const files = stack.files;
  const storedStack = await startLocalStack(storedDir, {
    processing: { mode: 'sync', spawn: 'never' },
    remote: remoteBase,
  });
  const stored = storedStack.files;
  try {
    const created = await files.createFromUrl(
      { url: `${base}/dot.png` },
      { principal },
    );
    assert.equal(created.info?.fileId, created.id);
    assert.equal(created.uploadState, 'uploading');
    releaseDot();
    const done = await waitFor(files, created.id);
    assert.equal(done.uploadState, 'verified');
    assert.equal(done.detectedMime, 'image/png');
    assert.ok(['queued', 'processing', 'ready'].includes(done.processingState));
    const storage = await openStorage(files.config.storage);
    try {
      const listed = await storage.list('');
      assert.ok(
        listed.some(
          (item) =>
            item.key.includes(created.id) && item.key.includes('_original'),
        ),
      );
    } finally {
      await storage.close?.();
    }

    const handler = createFilesHandler({
      files,
      async authenticate() {
        return principal;
      },
      async authorize() {
        return true;
      },
      async policy() {
        return {};
      },
    });
    const client = createUploadClient({
      endpoint: 'http://app.local',
      fetch: (input, init) => handler(new Request(input, init)),
    });
    const viaClient = await client.fromUrl(`${base}/other.png`);
    assert.equal(viaClient.fileId.startsWith('file_'), true);
    await waitFor(files, viaClient.fileId);

    const redirected = await files.createFromUrl(
      { url: `${base}/redirect` },
      { principal },
    );
    const redirectError = await waitFailed(files, redirected.id);
    assert.equal(redirectError, 'REMOTE_URL_BLOCKED');

    const limitedStack = await startLocalStack(path.join(dir, 'limited'), {
      processing: { mode: 'sync', spawn: 'never' },
      remote: {
        allowPrivate: true,
        allowedPorts: [port],
        maxBytes: 32,
        connectTimeoutMs: 500,
        timeoutMs: 2000,
      },
    });
    try {
      const huge = await limitedStack.files.createFromUrl(
        { url: `${base}/huge` },
        { principal },
      );
      assert.equal(
        await waitFailed(limitedStack.files, huge.id),
        'FILE_TOO_LARGE',
      );
    } finally {
      await limitedStack.files.close();
      await limitedStack.closeEmulator();
    }

    const text = await files.createFromUrl(
      { url: `${base}/text` },
      { principal },
    );
    assert.equal(await waitFailed(files, text.id), 'UNSUPPORTED_MIME');

    const slowStack = await startLocalStack(path.join(dir, 'slow'), {
      processing: { mode: 'sync', spawn: 'never' },
      remote: {
        allowPrivate: true,
        allowedPorts: [port],
        connectTimeoutMs: 200,
        timeoutMs: 300,
      },
    });
    try {
      const hanging = await slowStack.files.createFromUrl(
        { url: `${base}/hang` },
        { principal },
      );
      assert.equal(
        await waitFailed(slowStack.files, hanging.id),
        'REMOTE_URL_TIMEOUT',
      );
    } finally {
      await slowStack.files.close();
      await slowStack.closeEmulator();
    }

    const storedFile = await stored.createFromUrl(
      { url: `${base}/dot.png` },
      { principal },
    );
    const storedDone = await waitFor(stored, storedFile.id);
    assert.equal(storedDone.uploadState, 'verified');
    assert.equal(storedDone.metadata.filevoraSource, 'remote-url');
  } finally {
    releaseDot();
    await stack.files.close();
    await stack.closeEmulator();
    await storedStack.files.close();
    await storedStack.closeEmulator();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
    rmSync(storedDir, { recursive: true, force: true });
  }
});

test('close() waits for an in-flight URL import before closing the database', async () => {
  // 1.6.0: close() aborted running imports without waiting, so each import
  // recorded its failure after the database closed, which reopened SQLite and
  // recreated the removed data directory.
  let requested: () => void = () => undefined;
  const gotRequest = new Promise<void>((resolve) => {
    requested = resolve;
  });
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.write(Buffer.alloc(16, 1));
    requested();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-remote-close-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    remote: {
      allowPrivate: true,
      allowedPorts: [port],
      connectTimeoutMs: 1000,
      timeoutMs: 30_000,
      maxRedirects: 0,
    },
  });
  try {
    const created = await stack.files.createFromUrl(
      { url: `http://127.0.0.1:${port}/slow.bin` },
      { principal },
    );
    assert.equal(created.uploadState, 'uploading');
    await gotRequest;
    const started = Date.now();
    await stack.files.close();
    assert.ok(Date.now() - started < 5_000, 'close() hit its 5 s bound');
    rmSync(dir, { recursive: true, force: true });
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(
      existsSync(dir),
      false,
      'the aborted import touched the database after close()',
    );
  } finally {
    await stack.closeEmulator();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Polling deadline: generous for a loaded full run; a pass returns as soon as the state is reached. */
const WAIT_MS = 20_000;

async function waitFor(files: Files, id: string) {
  const started = Date.now();
  while (Date.now() - started < WAIT_MS) {
    const snap = await files.processingSnapshot(id, { principal });
    if (snap.terminal && snap.state === 'failed') {
      throw new Error(snap.errorCode ?? 'download failed');
    }
    const record = await files.get(id, { principal });
    if (record.uploadState === 'verified' && record.processingState !== 'none')
      return record;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('remote download did not finish');
}

async function waitFailed(files: Files, id: string) {
  const started = Date.now();
  while (Date.now() - started < WAIT_MS) {
    const snap = await files.processingSnapshot(id, { principal });
    if (snap.terminal && snap.errorCode) return snap.errorCode;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('remote download did not fail');
}
