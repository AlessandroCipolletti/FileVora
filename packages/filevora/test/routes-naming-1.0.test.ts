import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createFilesHandler } from '../dist/http/index.js';
import { matchRoute } from '../dist/http/route-table.js';
import { createTestFiles } from '../dist/testing/index.js';

const ROOT = path.resolve(import.meta.dirname, '../../..');

test('route ordering: /uploads/direct matches direct-upload before /uploads/:uploadId', () => {
  const direct = matchRoute('POST', '/uploads/direct');
  assert.equal(direct?.name, 'direct-upload');
  assert.equal(direct?.operation, 'upload.create');

  const directComplete = matchRoute('POST', '/uploads/direct/upl_123/complete');
  assert.equal(directComplete?.name, 'direct-complete');
  assert.equal(directComplete?.uploadId, 'upl_123');

  const getUpload = matchRoute('GET', '/uploads/upl_123');
  assert.equal(getUpload?.name, 'get-upload');
  assert.equal(getUpload?.uploadId, 'upl_123');

  assert.equal(matchRoute('GET', '/assets'), null);
  assert.equal(matchRoute('POST', '/sessions'), null);
  assert.equal(matchRoute('POST', '/pdf/merge'), null);
  assert.equal(matchRoute('POST', '/files/merge-pdf')?.name, 'pdf-merge');
  assert.equal(matchRoute('POST', '/files/from-url')?.name, 'from-url');
});

test('POST /retention/cleanup is gated by allowRetentionCleanup (default false)', async () => {
  const harness = await createTestFiles();
  try {
    const baseOptions = {
      files: harness.files,
      authenticate: async () => ({ id: 'admin_1', tenantId: 't_1' }),
      authorize: async () => true,
      policy: async () => ({}),
    };

    const blockedHandler = createFilesHandler(baseOptions);
    const blocked = await blockedHandler(
      new Request('http://localhost/retention/cleanup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      }),
    );
    assert.equal(blocked.status, 403);
    const blockedBody = (await blocked.json()) as { code?: string };
    assert.equal(blockedBody.code, 'FORBIDDEN');

    const allowedHandler = createFilesHandler({
      ...baseOptions,
      allowRetentionCleanup: true,
    });
    const allowed = await allowedHandler(
      new Request('http://localhost/retention/cleanup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      }),
    );
    assert.equal(allowed.status, 200);
  } finally {
    await harness.close();
  }
});

test('public docs contain zero legacy routes, payload fields, or error codes', () => {
  const docFiles = [
    'README.md',
    'llms.txt',
    'llms-full.txt',
    'filevora.integration.json',
    'skills/filevora/SKILL.md',
    'docs/agents/capabilities.hand.json',
    'docs/agents/capabilities.json',
    'schemas/openapi.json',
  ];
  const forbidden = [
    /\/sessions\b/,
    /\/assets\/from-url/,
    /\/pdf\/merge/,
    /\bASSET_NOT_FOUND\b/,
    /\bUPLOAD_SESSION_EXPIRED\b/,
    /\bcreateUploadSession\b/,
    /\buseAssetProgress\b/,
    /\bsemantic_search_assets\b/,
  ];
  for (const rel of docFiles) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const pattern of forbidden) {
      assert.equal(
        pattern.test(text),
        false,
        `Found forbidden legacy token ${pattern} in ${rel}`,
      );
    }
  }
});
