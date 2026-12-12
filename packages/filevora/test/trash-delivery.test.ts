import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFilesHandler } from '../dist/http/index.js';
import {
  deliveryCacheKey,
  readDeliveryCache,
} from '../dist/security/delivery-cache.js';
import { startLocalStack, TEST_REDIS_URL } from './local-stack.ts';
import { expectRejectsCode, uploadPng } from './trash-helpers.ts';
import { DatabaseSync } from 'node:sqlite';

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const SECRET = 'trash-delivery-signing-secret';

function handlerFor(files: import('../dist/server/index.js').Files) {
  return createFilesHandler({
    files,
    authenticate: async () => principal,
    authorize: async () => true,
    policy: async () => ({}),
  });
}

test('pre-trash delivery URLs fail after trash; cache clears; restore keeps old URLs dead', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-delivery-'));
  const stack = await startLocalStack(dir, {
    signingSecrets: [SECRET],
    publicBaseUrl: 'http://app.local',
    defaults: { allowPublicFiles: true },
    processing: { mode: 'sync', spawn: 'never' },
    delivery: { cacheEnabled: true, cacheTtlSeconds: 300 },
    queue: { redisUrl: TEST_REDIS_URL },
  });
  const files = stack.files;
  const handler = handlerFor(files);
  try {
    const uploaded = await uploadPng(files, principal);
    await files.setVisibility(uploaded.id, 'public', { principal });

    const hmac = await files.signUrl(
      uploaded.id,
      { version: '_original', baseUrl: 'http://app.local', expiresIn: 600 },
      { principal },
    );
    const proxy = await files.signProxyUrl(
      uploaded.id,
      { baseUrl: 'http://app.local' },
      { principal },
    );
    const ticket = await files.mintDownloadTicket(
      uploaded.id,
      { filename: 'dot.png', baseUrl: 'http://app.local' },
      { principal },
    );
    const publicUrl = `http://app.local/public/${uploaded.id}/_original`;

    assert.equal((await handler(new Request(hmac.url))).status, 200);
    assert.equal((await handler(new Request(proxy.url))).status, 200);
    assert.equal((await handler(new Request(ticket.url))).status, 200);
    assert.equal((await handler(new Request(publicUrl))).status, 200);

    const deliveryBefore = await files.getDeliveryUrls(
      uploaded.id,
      { baseUrl: 'http://app.local', expiresInSeconds: 600 },
      { principal },
    );
    assert.ok(deliveryBefore.original?.url);
    const saltBefore = (
      new DatabaseSync(path.join(dir, 'meta.sqlite'))
        .prepare('SELECT url_salt FROM filevora_assets WHERE id = ?')
        .get(uploaded.id) as { url_salt: string }
    ).url_salt;
    const cacheKey = deliveryCacheKey({
      tenantId: principal.tenantId,
      assetId: uploaded.id,
      salt: saltBefore,
      audience: 'public:direct:600',
    });
    assert.ok(await readDeliveryCache(cacheKey));

    await files.trash(uploaded.id, { principal });

    assert.equal(await readDeliveryCache(cacheKey), null);

    for (const url of [hmac.url, proxy.url, ticket.url, publicUrl]) {
      const response = await handler(new Request(url));
      assert.notEqual(response.status, 200, url);
      const body = (await response.json()) as { code?: string };
      assert.ok(
        body.code === 'DELIVERY_REVOKED' ||
          body.code === 'FILE_NOT_FOUND' ||
          body.code === 'DELIVERY_NOT_FOUND' ||
          body.code === 'DELIVERY_PRIVATE' ||
          body.code === 'DELIVERY_BAD_SIGNATURE',
        `unexpected ${body.code} for ${url}`,
      );
    }

    await expectRejectsCode(
      files.signUrl(
        uploaded.id,
        { baseUrl: 'http://app.local' },
        { principal },
      ),
      'FILE_NOT_FOUND',
    );
    await expectRejectsCode(
      files.signProxyUrl(
        uploaded.id,
        { baseUrl: 'http://app.local' },
        { principal },
      ),
      'FILE_NOT_FOUND',
    );
    await expectRejectsCode(
      files.mintDownloadTicket(
        uploaded.id,
        { baseUrl: 'http://app.local' },
        { principal },
      ),
      'FILE_NOT_FOUND',
    );
    await expectRejectsCode(
      files.getDeliveryUrls(
        uploaded.id,
        { baseUrl: 'http://app.local' },
        { principal },
      ),
      'FILE_NOT_FOUND',
    );

    await files.restore(uploaded.id, { principal });

    assert.equal((await handler(new Request(hmac.url))).status !== 200, true);
    assert.equal((await handler(new Request(proxy.url))).status !== 200, true);
    assert.equal((await handler(new Request(ticket.url))).status !== 200, true);

    const freshHmac = await files.signUrl(
      uploaded.id,
      { version: '_original', baseUrl: 'http://app.local', expiresIn: 600 },
      { principal },
    );
    const freshProxy = await files.signProxyUrl(
      uploaded.id,
      { baseUrl: 'http://app.local' },
      { principal },
    );
    const freshTicket = await files.mintDownloadTicket(
      uploaded.id,
      { filename: 'dot.png', baseUrl: 'http://app.local' },
      { principal },
    );
    assert.equal((await handler(new Request(freshHmac.url))).status, 200);
    assert.equal((await handler(new Request(freshProxy.url))).status, 200);
    assert.equal((await handler(new Request(freshTicket.url))).status, 200);
    assert.equal((await handler(new Request(publicUrl))).status, 200);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
