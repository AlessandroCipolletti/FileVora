import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { signHlsToken, verifyHlsToken } from '../dist/security/hls-token.js';
import {
  signDeliveryToken,
  verifyDeliveryToken,
} from '../dist/security/delivery.js';
import { NEW_SECRET, OLD_SECRET } from './hls-delivery-helpers.ts';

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
