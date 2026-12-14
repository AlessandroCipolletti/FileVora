import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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

  await assert.rejects(
    () => checkRemoteUrl('file:///etc/passwd', policy),
    (error: unknown) => codeOf(error) === 'REMOTE_URL_SCHEME',
  );
  await assert.rejects(
    () => checkRemoteUrl('http://user:secret@example.com/a', policy),
    (error: unknown) => codeOf(error) === 'REMOTE_URL_CREDENTIALS',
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
