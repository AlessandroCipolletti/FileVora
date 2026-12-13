/**
 * Prompt test #19: every 1.3 jobs/events route asks `authorize` for its own
 * operation, and a deny of exactly that operation answers 403.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFilesHandler } from '../dist/http/index.js';
import { HTTP_ROUTES } from '../dist/http/route-table.js';
import { startLocalStack } from './local-stack.ts';

const principal = { id: 'user-authz', tenantId: 'tenant-jobs-authz' };

const CASES: Array<{
  method: string;
  url: string;
  operation: string;
  body?: string;
}> = [
  { method: 'GET', url: '/jobs?state=failed', operation: 'jobs.read' },
  { method: 'GET', url: '/jobs/job_x', operation: 'jobs.read' },
  { method: 'POST', url: '/jobs/job_x/retry', operation: 'jobs.retry' },
  { method: 'POST', url: '/jobs/job_x/cancel', operation: 'jobs.cancel' },
  {
    method: 'POST',
    url: '/jobs/retry',
    operation: 'jobs.retry.bulk',
    body: '{"dryRun":true}',
  },
  {
    method: 'POST',
    url: '/files/file_x/reprocess',
    operation: 'files.reprocess',
    body: '{}',
  },
  { method: 'GET', url: '/events?wait=0', operation: 'events.read' },
  { method: 'GET', url: '/events/stream', operation: 'events.read' },
];

test('each jobs/events route authorizes its own operation; deny is 403', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-jobs-authz-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    // The table covers every route that uses a 1.3 operation.
    const newOps = new Set(CASES.map((c) => c.operation));
    const routed = HTTP_ROUTES.filter((r) => newOps.has(r.operation)).map(
      (r) => `${r.method} ${r.path}`,
    );
    assert.equal(routed.length, CASES.length, routed.join(', '));

    for (const item of CASES) {
      const seen: string[] = [];
      const handler = createFilesHandler({
        files: stack.files,
        authenticate: async () => principal,
        authorize: async ({ operation }) => {
          seen.push(operation);
          return operation !== item.operation;
        },
        policy: async () => ({}),
      });
      const res = await handler(
        new Request(`http://localhost${item.url}`, {
          method: item.method,
          ...(item.body
            ? {
                body: item.body,
                headers: { 'content-type': 'application/json' },
              }
            : {}),
        }),
      );
      assert.equal(res.status, 403, `${item.method} ${item.url}`);
      assert.deepEqual(seen, [item.operation], `${item.method} ${item.url}`);
      const body = (await res.json()) as { code?: string };
      assert.equal(body.code, 'FORBIDDEN');
    }
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
