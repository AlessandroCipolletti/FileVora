/**
 * HTTP bulk/archive routes use withFilesBulkAuth: bulk gate + authorizeMany.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFilesHandler } from '../dist/http/index.js';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './trash-helpers.ts';

const principal = { id: 'user-http-bulk', tenantId: 'tenant-http-bulk' };

test('POST /files/bulk/trash uses bulk.trash gate and authorizeMany', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-http-auth-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const allow = await uploadPng(stack.files, principal, {
      filename: 'a.png',
    });
    const deny = await uploadPng(stack.files, principal, { filename: 'b.png' });
    const gateOps: string[] = [];
    const manyCalls: number[] = [];

    const handler = createFilesHandler({
      files: stack.files,
      authenticate: async () => principal,
      authorize: async ({ operation, file }) => {
        if (file === null) {
          gateOps.push(operation);
          return operation === 'bulk.trash';
        }
        return true;
      },
      authorizeMany: async ({ files, operation }) => {
        manyCalls.push(files.length);
        const out: Record<string, boolean> = {};
        for (const record of files) {
          out[record.id] = record.id === allow.id;
        }
        assert.equal(operation, 'file.trash');
        return out;
      },
      policy: async () => ({}),
    });

    const res = await handler(
      new Request('http://localhost/files/bulk/trash', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fileIds: [allow.id, deny.id] }),
      }),
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      succeeded: number;
      failed: number;
      items: Array<{ fileId: string; ok: boolean; errorCode?: string }>;
    };
    assert.deepEqual(gateOps, ['bulk.trash']);
    assert.ok(manyCalls.length >= 1);
    assert.equal(body.succeeded, 1);
    assert.equal(body.failed, 1);
    const denied = body.items.find((item) => item.fileId === deny.id);
    assert.equal(denied?.ok, false);
    assert.equal(denied?.errorCode, 'FORBIDDEN');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /files/archive returns 201 ArchiveGrant', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-archive-http-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const file = await uploadPng(stack.files, principal, {
      filename: 'one.png',
    });
    const handler = createFilesHandler({
      files: stack.files,
      authenticate: async () => principal,
      authorize: async () => true,
      policy: async () => ({}),
    });
    const res = await handler(
      new Request('http://localhost/files/archive', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fileIds: [file.id], filename: 'bundle.zip' }),
      }),
    );
    assert.equal(res.status, 201);
    const grant = (await res.json()) as { archiveId?: string; url?: string };
    assert.ok(grant.archiveId?.startsWith('arc_'));
    assert.ok(grant.url?.includes('/content/archive/'));
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
