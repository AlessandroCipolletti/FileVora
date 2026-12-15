import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  bulkGateOperation,
  bulkItemAuthorizeOperation,
} from '../dist/bulk/authorize.js';
import type { BulkInput, BulkJobRef, BulkResult } from '../dist/types/index.js';
import type { Files } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
import { expectRejectsCode, uploadPng } from './trash-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };

function isBulkResult(out: BulkResult | BulkJobRef): out is BulkResult {
  return 'items' in out;
}

async function bulkSync(
  files: Files,
  input: BulkInput,
  requestCtx: Parameters<Files['bulk']>[1],
): Promise<BulkResult> {
  const out = await files.bulk(input, requestCtx);
  if (!isBulkResult(out)) {
    throw new Error('expected synchronous bulk result');
  }
  return out;
}

test('bulkGateOperation and bulkItemAuthorizeOperation map bulk ops', () => {
  assert.equal(bulkGateOperation('trash'), 'bulk.trash');
  assert.equal(bulkItemAuthorizeOperation('trash'), 'file.trash');
  assert.equal(bulkItemAuthorizeOperation('reprocess'), 'files.reprocess');
  assert.equal(bulkItemAuthorizeOperation('tags'), 'file.visibility');
});

test('bulk.<operation> denial refuses the whole request', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-auth-gate-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const record = await uploadPng(stack.files, principal);
    const gateOps: string[] = [];
    await expectRejectsCode(
      stack.files.bulk(
        { operation: 'trash', fileIds: [record.id] },
        {
          principal,
          authorize: async ({ operation, file }) => {
            if (file === null) gateOps.push(operation);
            return operation !== 'bulk.trash';
          },
        },
      ),
      'FORBIDDEN',
    );
    assert.deepEqual(gateOps, ['bulk.trash']);
    const after = await stack.files.get(record.id, { principal });
    assert.equal(after.trashedAt, null);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('per-item denial reports FORBIDDEN and skips only denied files', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-auth-item-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const allow = await uploadPng(stack.files, principal, {
      filename: 'a.png',
      onDuplicate: 'store',
    });
    const deny = await uploadPng(stack.files, principal, {
      filename: 'b.png',
      onDuplicate: 'store',
    });
    const itemOps: string[] = [];

    const result = await bulkSync(
      stack.files,
      { operation: 'trash', fileIds: [allow.id, deny.id] },
      {
        principal,
        authorize: async ({ operation, file }) => {
          if (operation === 'bulk.trash') return true;
          if (operation === 'file.trash' && file) {
            itemOps.push(file.id);
            return file.id === allow.id;
          }
          return true;
        },
      },
    );

    assert.equal(result.succeeded, 1);
    assert.equal(result.failed, 1);
    const denied = result.items.find((row) => row.fileId === deny.id);
    assert.equal(denied?.ok, false);
    assert.equal(denied?.errorCode, 'FORBIDDEN');
    const trashedEvents = (
      await stack.files.listEvents({ principal }, { fileId: allow.id })
    ).events.filter((event) => event.type === 'file.trashed');
    assert.equal(trashedEvents.length, 1);
    const blocked = await stack.files.get(deny.id, { principal });
    assert.equal(blocked.trashedAt, null);
    assert.deepEqual(itemOps.sort(), [allow.id, deny.id].sort());
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('authorizeMany matches per-item authorize outcomes', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-auth-many-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const a = await uploadPng(stack.files, principal, { filename: 'a.png' });
    const b = await uploadPng(stack.files, principal, { filename: 'b.png' });
    const c = await uploadPng(stack.files, principal, { filename: 'c.png' });

    const denyIds = new Set([b.id]);

    const perItem = await bulkSync(
      stack.files,
      {
        operation: 'favorite',
        fileIds: [a.id, b.id, c.id],
        params: { favorite: true },
      },
      {
        principal,
        authorize: async ({ operation, file }) => {
          if (operation.startsWith('bulk.')) return true;
          if (file && operation === 'file.visibility') {
            return !denyIds.has(file.id);
          }
          return true;
        },
      },
    );

    for (const id of [a.id, b.id, c.id]) {
      await stack.files.setFavorite(id, false, { principal });
    }

    let manyCalls = 0;
    let manyFiles = 0;
    const withMany = await bulkSync(
      stack.files,
      {
        operation: 'favorite',
        fileIds: [a.id, b.id, c.id],
        params: { favorite: true },
      },
      {
        principal,
        authorize: async ({ operation }) => {
          if (operation.startsWith('bulk.')) return true;
          throw new Error(
            'per-item authorize should not run when authorizeMany is set',
          );
        },
        authorizeMany: async ({ operation, files }) => {
          manyCalls += 1;
          manyFiles += files.length;
          assert.equal(operation, 'file.visibility');
          const out: Record<string, boolean> = {};
          for (const file of files) {
            out[file.id] = !denyIds.has(file.id);
          }
          return out;
        },
      },
    );

    assert.equal(manyCalls, 1);
    assert.equal(manyFiles, 3);

    const summarize = (items: typeof perItem.items) =>
      items
        .map((row) => `${row.fileId}:${row.ok ? 'ok' : row.errorCode}`)
        .sort()
        .join(',');

    assert.equal(summarize(perItem.items), summarize(withMany.items));
    assert.equal(perItem.succeeded, withMany.succeeded);
    assert.equal(perItem.failed, withMany.failed);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('authorizeMany is chunked at 100 files', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-auth-chunk-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    bulk: { maxSyncItems: 150 },
  });
  try {
    const ids: string[] = [];
    for (let i = 0; i < 105; i += 1) {
      const record = await uploadPng(stack.files, principal, {
        filename: `f-${i}.png`,
      });
      ids.push(record.id);
    }
    const chunkSizes: number[] = [];
    await bulkSync(
      stack.files,
      { operation: 'favorite', fileIds: ids, params: { favorite: true } },
      {
        principal,
        authorize: async ({ operation }) => operation.startsWith('bulk.'),
        authorizeMany: async ({ files }) => {
          chunkSizes.push(files.length);
          const out: Record<string, boolean> = {};
          for (const file of files) out[file.id] = true;
          return out;
        },
      },
    );
    assert.deepEqual(chunkSizes, [100, 5]);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
