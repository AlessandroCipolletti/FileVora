import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { FileSdkError } from '../dist/errors/error.js';
import { verifyWebhookSignature } from '../dist/server/index.js';
import { samplePng } from '../dist/testing/index.js';
import { runWorker } from '../dist/worker/index.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack } from './local-stack.ts';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);

interface JsonSchema {
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  required?: string[];
  minLength?: number;
  minimum?: number;
  maximum?: number;
  format?: string;
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean | JsonSchema;
}

function assertMatchesSchema(
  value: unknown,
  schema: JsonSchema,
  at = '$',
): void {
  if ('const' in schema) {
    assert.deepEqual(
      value,
      schema.const,
      `${at}: expected const ${String(schema.const)}`,
    );
  }
  if (schema.enum) {
    assert.ok(
      schema.enum.includes(value),
      `${at}: expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`,
    );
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
    assert.ok(
      ok,
      `${at}: expected type ${types.join('|')}, got ${typeof value}`,
    );
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined) {
      assert.ok(
        value.length >= schema.minLength,
        `${at}: string shorter than ${schema.minLength}`,
      );
    }
    if (schema.format === 'date-time') {
      assert.ok(
        !Number.isNaN(Date.parse(value)) && value.includes('T'),
        `${at}: expected ISO-8601 date-time, got ${value}`,
      );
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined) {
      assert.ok(value >= schema.minimum, `${at}: ${value} < ${schema.minimum}`);
    }
    if (schema.maximum !== undefined) {
      assert.ok(value <= schema.maximum, `${at}: ${value} > ${schema.maximum}`);
    }
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      assert.ok(key in record, `${at}: missing required property ${key}`);
    }
    for (const [key, propValue] of Object.entries(record)) {
      if (schema.properties && key in schema.properties) {
        assertMatchesSchema(propValue, schema.properties[key]!, `${at}.${key}`);
      } else if (
        schema.additionalProperties &&
        typeof schema.additionalProperties === 'object'
      ) {
        assertMatchesSchema(
          propValue,
          schema.additionalProperties,
          `${at}.${key}`,
        );
      } else if (schema.additionalProperties === false) {
        assert.fail(`${at}: unexpected property ${key}`);
      }
    }
  }
}

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const secret = 'webhook-secret';

function signature(timestamp: string, body: string): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${body}`)
    .digest('hex');
}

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
    const timestamp = request.headers['x-filevora-timestamp'];
    const header = request.headers['x-filevora-signature'];
    events.push({
      event: String(request.headers['x-filevora-event']),
      body: JSON.parse(body) as Record<string, unknown>,
    });
    response.writeHead(204);
    response.end();
    assert.equal(typeof timestamp, 'string');
    assert.equal(header, `sha256=${signature(String(timestamp), body)}`);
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

test('webhook targets use the URL import blocks and allow localhost only by opt-in', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-hook-policy-'));
  const blockedStack = await startLocalStack(dir, {
    webhooks: { allowLoopback: false, url: 'http://127.0.0.1:9/hook', secret },
  });
  const blocked = blockedStack.files;
  try {
    await assert.rejects(
      blocked.createUpload(
        { filename: 'a.png', mimeType: 'image/png', bytes: 8 },
        { principal },
      ),
      (error: unknown) =>
        error instanceof FileSdkError && error.code === 'WEBHOOK_REJECTED',
    );
  } finally {
    await blockedStack.files.close();
    await blockedStack.closeEmulator();
  }
  const dir2 = mkdtempSync(path.join(tmpdir(), 'filevora-hook-policy-2-'));
  const remoteStack = await startLocalStack(dir2, {
    webhooks: {
      allowLoopback: true,
      url: 'http://10.1.2.3/hook',
      secret,
    },
  });
  const remote = remoteStack.files;
  try {
    await assert.rejects(
      remote.createUpload(
        { filename: 'a.png', mimeType: 'image/png', bytes: 8 },
        { principal },
      ),
      (error: unknown) =>
        error instanceof FileSdkError && error.code === 'REMOTE_URL_BLOCKED',
    );
  } finally {
    await remoteStack.files.close();
    await remoteStack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('completion webhooks send the signed progress payload', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-hook-'));
  const hook = await listen();
  const stack = await startLocalStack(dir, {
    signingSecrets: ['signing-secret-value'],
    publicBaseUrl: 'http://files.test',
    upload: { chunkBytes: 64 * 1024 },
    processing: { mode: 'worker', spawn: 'never' },
    descriptions: { enabled: false },
    webhooks: { allowLoopback: true, url: hook.url, secret },
  });
  const files = stack.files;
  const options = workerConfigOptions(files.config);
  try {
    const png = samplePng();
    const session = await files.createUpload(
      { filename: 'dot.png', mimeType: 'image/png', bytes: png.byteLength },
      { principal },
    );
    await files.writePart(session.id, 1, png, { principal });
    const saved = await files.completeUpload(session.id, {}, { principal });
    assert.equal(saved.metadata.filevoraWebhookSecret, undefined);
    for (let attempt = 0; attempt < 6 && hook.events.length < 2; attempt += 1) {
      await runWorker({ once: true, options });
    }
    const names = hook.events.map((event) => event.event);
    assert.ok(names.includes('upload.completed'));
    assert.ok(names.includes('processing.completed'));

    const progressSchema = JSON.parse(
      readFileSync(
        path.join(repoRoot, 'schemas/progress-event.schema.json'),
        'utf8',
      ),
    ) as JsonSchema;
    const webhookSchema = JSON.parse(
      readFileSync(
        path.join(repoRoot, 'schemas/webhook-body.schema.json'),
        'utf8',
      ),
    ) as JsonSchema;

    const eventIds = new Set<string>();
    for (const received of hook.events) {
      assertMatchesSchema(received.body, webhookSchema);
      assert.equal(received.body.schemaVersion, 1);
      assert.equal(received.body.event, received.event);
      assert.equal(typeof received.body.eventId, 'string');
      assert.ok(String(received.body.eventId).startsWith('evt_'));
      eventIds.add(String(received.body.eventId));
    }
    assert.equal(eventIds.size, hook.events.length);

    const snapshot = await files.processingSnapshot(
      saved.id,
      { principal },
      {
        baseUrl: 'http://files.test',
      },
    );
    assertMatchesSchema(snapshot, progressSchema);
    assert.equal(snapshot.schemaVersion, 1);

    const streamed: unknown[] = [];
    for await (const frame of files.watchProgress(
      saved.id,
      { principal },
      {
        baseUrl: 'http://files.test',
      },
    )) {
      assertMatchesSchema(frame, progressSchema);
      streamed.push(frame);
    }
    assert.ok(streamed.length >= 1);

    const done = hook.events.find(
      (event) => event.event === 'processing.completed',
    );
    const versions = done?.body.versions as
      Record<string, { url?: string }> | undefined;
    assert.equal(done?.body.fileId, saved.id);
    assert.equal(typeof versions?._original?.url, 'string');
    assert.equal(typeof versions?.thumbnail?.url, 'string');
    assert.equal(
      verifyWebhookSignature({
        secret,
        body: JSON.stringify(done?.body),
        timestamp: String(Math.floor(Date.now() / 1000)),
        signature: `sha256=${signature(String(Math.floor(Date.now() / 1000)), JSON.stringify(done?.body))}`,
      }),
      true,
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    await hook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
