import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildWebhookBody } from '../dist/webhooks/payload.js';
import { runWorker } from '../dist/worker/index.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './trash-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const secret = 'trash-webhook-secret';
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);

interface JsonSchema {
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean | JsonSchema;
}

function assertMatchesSchema(
  value: unknown,
  schema: JsonSchema,
  at = '$',
): void {
  if ('const' in schema) {
    assert.deepEqual(value, schema.const, `${at}: const`);
  }
  if (schema.enum) {
    assert.ok(schema.enum.includes(value), `${at}: enum`);
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = types.some((t) => {
      if (t === 'null') return value === null;
      if (t === 'array') return Array.isArray(value);
      if (t === 'object')
        return (
          typeof value === 'object' && value !== null && !Array.isArray(value)
        );
      if (t === 'integer')
        return typeof value === 'number' && Number.isInteger(value);
      return typeof value === t;
    });
    assert.ok(ok, `${at}: type`);
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      assert.ok(key in record, `${at}: missing ${key}`);
    }
    for (const [key, propValue] of Object.entries(record)) {
      if (schema.properties && key in schema.properties) {
        assertMatchesSchema(propValue, schema.properties[key]!, `${at}.${key}`);
      } else if (schema.additionalProperties === false) {
        assert.fail(`${at}: unexpected ${key}`);
      }
    }
  }
}

const progressStub = {
  schemaVersion: 1 as const,
  fileId: 'file_trash_hook',
  jobId: null,
  state: 'ready',
  phase: 'processing' as const,
  percentage: 100,
  etaMs: null,
  quiet: true,
  terminal: true,
};

test('file.trashed, file.restored, and file.purged bodies match webhook-body.schema.json', () => {
  const schema = JSON.parse(
    readFileSync(
      path.join(repoRoot, 'schemas/webhook-body.schema.json'),
      'utf8',
    ),
  ) as JsonSchema;
  const trashed = buildWebhookBody(progressStub, 'file.trashed', {
    trashReason: 'user',
    purgeAfter: new Date(Date.now() + 86_400_000).toISOString(),
  });
  const restored = buildWebhookBody(progressStub, 'file.restored');
  const purged = buildWebhookBody(progressStub, 'file.purged', {
    trashReason: 'retention',
    purgeAfter: new Date().toISOString(),
  });
  for (const body of [trashed, restored, purged]) {
    assertMatchesSchema(body, schema);
    assert.equal(body.schemaVersion, 1);
  }
  assert.equal(trashed.event, 'file.trashed');
  assert.equal(trashed.trashReason, 'user');
  assert.equal(restored.event, 'file.restored');
  assert.equal(purged.event, 'file.purged');
});

async function listen(): Promise<{
  url: string;
  events: Array<{ event: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}> {
  const events: Array<{ event: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    events.push({
      event: String(request.headers['x-filevora-event']),
      body: JSON.parse(body) as Record<string, unknown>,
    });
    response.writeHead(204);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return {
    url: `http://127.0.0.1:${address.port}/hook`,
    events,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

test('trash lifecycle webhooks are delivered through the worker', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-wh-'));
  const hook = await listen();
  const stack = await startLocalStack(dir, {
    processing: { mode: 'worker', spawn: 'never' },
    webhooks: { allowLoopback: true, url: hook.url, secret },
  });
  const options = workerConfigOptions(stack.files.config);
  try {
    const record = await uploadPng(stack.files, principal);
    await stack.files.trash(record.id, { principal });
    await stack.files.restore(record.id, { principal });
    await stack.files.purge(record.id, { principal });

    for (let attempt = 0; attempt < 12; attempt += 1) {
      await runWorker({ once: true, maxIdleMs: 400, options });
      const names = new Set(hook.events.map((event) => event.event));
      if (
        names.has('file.trashed') &&
        names.has('file.restored') &&
        names.has('file.purged')
      ) {
        break;
      }
    }

    const names = new Set(hook.events.map((event) => event.event));
    assert.ok(names.has('file.trashed'), `got ${[...names].join(',')}`);
    assert.ok(names.has('file.restored'), `got ${[...names].join(',')}`);
    assert.ok(names.has('file.purged'), `got ${[...names].join(',')}`);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    await hook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
