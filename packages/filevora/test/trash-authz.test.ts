import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFilesHandler } from '../dist/http/index.js';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './trash-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };

test('trash routes call authorize with distinct operations; deny returns 403', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-authz-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const record = await uploadPng(stack.files, principal);
    const seen: string[] = [];
    const handler = createFilesHandler({
      files: stack.files,
      authenticate: async () => principal,
      authorize: async ({ operation }) => {
        seen.push(operation);
        return false;
      },
      policy: async () => ({}),
    });

    const cases: Array<{ method: string; url: string; operation: string }> = [
      {
        method: 'POST',
        url: `http://app.local/files/${record.id}/trash`,
        operation: 'file.trash',
      },
      {
        method: 'POST',
        url: `http://app.local/files/${record.id}/restore`,
        operation: 'file.restore',
      },
      {
        method: 'POST',
        url: `http://app.local/files/${record.id}/purge`,
        operation: 'file.purge',
      },
      {
        method: 'POST',
        url: 'http://app.local/trash/empty',
        operation: 'trash.empty',
      },
      {
        method: 'POST',
        url: 'http://app.local/files/trash',
        operation: 'file.trash',
      },
      {
        method: 'POST',
        url: 'http://app.local/files/restore',
        operation: 'file.restore',
      },
    ];

    for (const item of cases) {
      seen.length = 0;
      const response = await handler(
        new Request(item.url, {
          method: item.method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(
            item.url.endsWith('/files/trash') ||
              item.url.endsWith('/files/restore')
              ? { fileIds: [record.id] }
              : item.url.endsWith('/trash/empty')
                ? { dryRun: true }
                : {},
          ),
        }),
      );
      assert.equal(response.status, 403, item.url);
      const body = (await response.json()) as { code?: string };
      assert.equal(body.code, 'FORBIDDEN');
      assert.ok(
        seen.includes(item.operation),
        `${item.url} expected ${item.operation}, saw ${seen.join(',')}`,
      );
    }
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
