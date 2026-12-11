import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFilesHandler } from '../dist/http/index.js';
import { runWorker } from '../dist/worker/index.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack } from './local-stack.ts';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const principal = { id: 'user-a', tenantId: 'tenant-a' };

async function harness(dir: string, spawn: 'never' | 'on-demand') {
  const stack = await startLocalStack(dir, {
    upload: { chunkBytes: 64 * 1024 },
    processing: { mode: 'worker', spawn },
    defaults: {
      allowedMimeTypes: ['image/png'],
      maxFileBytes: 10 * 1024 * 1024,
    },
  });
  const files = stack.files;
  const handler = createFilesHandler({
    files,
    async authenticate(request) {
      const id = request.headers.get('x-user');
      const tenantId = request.headers.get('x-tenant');
      if (!id || !tenantId) return null;
      return { id, tenantId };
    },
    async authorize() {
      return true;
    },
    async policy() {
      return {};
    },
  });
  return {
    files,
    handler,
    options: workerConfigOptions(files.config),
    stack,
  };
}

async function upload(handler: (request: Request) => Promise<Response>) {
  const body = PNG;
  const created = await handler(
    new Request('http://app.local/uploads', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-user': 'user-a',
        'x-tenant': 'tenant-a',
      },
      body: JSON.stringify({
        filename: 'dot.png',
        mimeType: 'image/png',
        bytes: body.byteLength,
      }),
    }),
  );
  const session = (await created.json()) as {
    id: string;
    fileId: string;
  };
  const part = await handler(
    new Request(`http://app.local/uploads/${session.id}/parts/1`, {
      method: 'PUT',
      headers: { 'x-user': 'user-a', 'x-tenant': 'tenant-a' },
      body,
    }),
  );
  const written = (await part.json()) as { etag: string };
  const completed = await handler(
    new Request(`http://app.local/uploads/${session.id}/complete`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-user': 'user-a',
        'x-tenant': 'tenant-a',
      },
      body: JSON.stringify({ parts: [{ partNumber: 1, etag: written.etag }] }),
    }),
  );
  const completedBody = (await completed.json()) as { file: { id: string } };
  return { session, file: completedBody.file };
}

async function versions(
  handler: (request: Request) => Promise<Response>,
  fileId: string,
) {
  const response = await handler(
    new Request(`http://app.local/files/${fileId}/versions`, {
      headers: { 'x-user': 'user-a', 'x-tenant': 'tenant-a' },
    }),
  );
  assert.equal(response.status, 200);
  return (await response.json()) as {
    fileId: string;
    status: string;
    versions: Record<string, { url: string }>;
  };
}

test('upload start returns a stable asset id and versions keep the original', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-asset-'));
  const { files, handler, options, stack } = await harness(dir, 'never');
  try {
    const { session, file } = await upload(handler);
    assert.equal(file.id, session.fileId);
    const pending = await versions(handler, session.fileId);
    assert.equal(pending.fileId, session.fileId);
    assert.match(
      pending.versions._original?.url ?? '',
      /\/content\/|X-Amz-Algorithm/,
    );
    assert.equal(pending.status, 'queued');
    const listed = await handler(
      new Request('http://app.local/files', {
        headers: { 'x-user': 'user-a', 'x-tenant': 'tenant-a' },
      }),
    );
    const ids = (await listed.json()) as { items: Array<{ id: string }> };
    assert.ok(ids.items.some((item) => item.id === session.fileId));
    const hidden = await handler(
      new Request('http://app.local/files', {
        headers: { 'x-user': 'user-b', 'x-tenant': 'tenant-b' },
      }),
    );
    const other = (await hidden.json()) as { items: Array<{ id: string }> };
    assert.deepEqual(other.items, []);
    const sqlPath = path.join(dir, 'meta.sqlite');
    const { openSqlite } = await import('../dist/metadata/sqlite.js');
    const sql = openSqlite(sqlPath);
    await sql.run(
      `UPDATE filevora_assets SET processing_state = 'failed' WHERE id = ?`,
      [session.fileId],
    );
    await sql.close();
    const failed = await versions(handler, session.fileId);
    assert.equal(failed.status, 'failed');
    assert.match(
      failed.versions._original?.url ?? '',
      /\/content\/|X-Amz-Algorithm/,
    );
    const second = await upload(handler);
    let ready = await versions(handler, second.session.fileId);
    for (
      let attempt = 0;
      attempt < 4 && !ready.versions.thumbnail?.url;
      attempt += 1
    ) {
      await runWorker({ options, once: true });
      ready = await versions(handler, second.session.fileId);
    }
    assert.match(
      ready.versions.thumbnail?.url ?? '',
      /\/content\/|X-Amz-Algorithm/,
    );
    assert.match(
      ready.versions._original?.url ?? '',
      /\/content\/|X-Amz-Algorithm/,
    );
    const stored = await files.get(second.session.fileId, { principal });
    assert.equal(stored.id, second.session.fileId);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
