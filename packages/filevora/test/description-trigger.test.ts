import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { FilesOptions } from '../dist/config/schema.js';
import { createFilesHandler } from '../dist/http/index.js';
import type { Files } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { sampleMp4, samplePdf, samplePng } from '../dist/testing/index.js';
import { runWorker } from '../dist/worker/index.js';
import { createMockGemini } from './search-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const ctx = { principal };
const secret = 'webhook-secret';
const RAW_PROVIDER_MESSAGE = 'API key test-key is invalid for this project';

type Mode = 'sync' | 'inline';
type Snapshot = Awaited<ReturnType<Files['processingSnapshot']>> & {
  description?: {
    status: string;
    terminal: boolean;
    errorCode?: string;
  };
};

interface Env {
  dir: string;
  files: Files;
  options: FilesOptions;
  mode: Mode;
  gemini: ReturnType<typeof createMockGemini>;
  control: {
    failDescribe: boolean;
    delayMs: number;
    attempts: number;
    /** When set, the description request waits for it. */
    gate?: Promise<void>;
  };
  hook: Hook | undefined;
}

interface Hook {
  url: string;
  events: Array<{ event: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(
  what: string,
  read: () => Promise<T | undefined | false>,
  timeoutMs = 8_000,
): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(40);
  }
}

async function listen(): Promise<Hook> {
  const events: Hook['events'] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const timestamp = String(request.headers['x-filevora-timestamp']);
    const expected = createHmac('sha256', secret)
      .update(`${timestamp}.${body}`)
      .digest('hex');
    assert.equal(request.headers['x-filevora-signature'], `sha256=${expected}`);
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

async function withEnv(
  mode: Mode,
  extra: Partial<FilesOptions>,
  run: (env: Env) => Promise<void>,
  options: { webhook?: boolean } = {},
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-describe-trigger-'));
  const gemini = createMockGemini();
  const control: Env['control'] = {
    failDescribe: false,
    delayMs: 0,
    attempts: 0,
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    if (String(input).includes(':generateContent')) {
      control.attempts += 1;
      if (control.gate) await control.gate;
      if (control.delayMs) await sleep(control.delayMs);
      if (control.failDescribe) {
        return new Response(RAW_PROVIDER_MESSAGE, { status: 400 });
      }
    }
    return gemini.fetchImpl(input, init);
  };
  const hook = options.webhook ? await listen() : undefined;
  const stack = await startLocalStack(dir, {
    processing: { mode: mode === 'sync' ? 'sync' : 'worker', spawn: 'never' },
    upload: { chunkBytes: 64 * 1024 },
    signingSecrets: ['signing-secret-value'],
    publicBaseUrl: 'http://files.test',
    descriptions: { apiKey: 'test-key', fetchImpl, retryDelayMs: 0 },
    ...(hook
      ? { webhooks: { allowLoopback: true, url: hook.url, secret } }
      : {}),
    ...extra,
  });
  const files = stack.files;
  const filesOptions = workerConfigOptions(files.config);
  const stop = new AbortController();
  const worker =
    mode === 'inline'
      ? runWorker({ options: filesOptions, signal: stop.signal })
      : Promise.resolve();
  try {
    await run({
      dir,
      files,
      options: filesOptions,
      mode,
      gemini,
      control,
      hook,
    });
  } finally {
    stop.abort();
    await Promise.race([worker.catch(() => undefined), sleep(4000)]);
    await stack.files.close();
    await stack.closeEmulator();
    await hook?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function db(env: Env): DatabaseSync {
  const sqlite = new DatabaseSync(path.join(env.dir, 'meta.sqlite'));
  sqlite.exec('PRAGMA journal_mode = WAL');
  sqlite.exec('PRAGMA busy_timeout = 5000');
  return sqlite;
}

function setPending(env: Env, assetId: string): void {
  const sqlite = db(env);
  try {
    sqlite
      .prepare(
        `UPDATE filevora_assets SET describe_requested = 1, description_status = 'pending',
         description_error = NULL, description_long = NULL, description_short = NULL
         WHERE id = ?`,
      )
      .run(assetId);
  } finally {
    sqlite.close();
  }
}

async function upload(
  env: Env,
  body: Uint8Array,
  input: {
    filename: string;
    mimeType: string;
    describe?: boolean;
    preset?: string;
  },
) {
  const session = await env.files.createUpload(
    {
      filename: input.filename,
      mimeType: input.mimeType,
      bytes: body.byteLength,
      ...(input.describe !== undefined ? { describe: input.describe } : {}),
      ...(input.preset ? { preset: input.preset } : {}),
    },
    ctx,
  );
  await env.files.writePart(session.id, 1, body, ctx);
  return env.files.completeUpload(session.id, {}, ctx);
}

const snapshot = (env: Env, assetId: string) =>
  env.files.processingSnapshot(assetId, ctx, {
    baseUrl: 'http://files.test',
  }) as Promise<Snapshot>;

/** Wait on the stored status, so trigger tests do not depend on the progress field. */
async function settled(env: Env, assetId: string) {
  const record = await waitFor(`description of ${assetId}`, async () => {
    const current = await env.files.get(assetId, ctx);
    const status = current.description?.status;
    return status === 'done' || status === 'failed' ? current : false;
  });
  return {
    status: record.description?.status ?? null,
    state: record.processingState,
  };
}

/**
 * Wait on the progress snapshot itself, for both processing and description. The description
 * can finish first, because it starts as soon as the optimized copy exists.
 */
async function settledSnapshot(env: Env, assetId: string): Promise<Snapshot> {
  return waitFor(`description of ${assetId}`, async () => {
    const current = await snapshot(env, assetId);
    return current.terminal && current.description?.terminal ? current : false;
  });
}

async function describeStatus(env: Env, assetId: string) {
  return (await env.files.get(assetId, ctx)).description?.status ?? null;
}

for (const mode of ['sync', 'inline'] as const) {
  const label = (name: string) => `${name} (${mode})`;

  test(
    label('the default preset describes an image once and progress says so'),
    async () => {
      await withEnv(mode, {}, async (env) => {
        const saved = await upload(env, samplePng(), {
          filename: 'dot.png',
          mimeType: 'image/png',
          describe: true,
        });
        const final = await settledSnapshot(env, saved.id);
        assert.deepEqual(final.description, { status: 'done', terminal: true });
        assert.equal(final.state, 'ready');
        assert.equal(env.control.attempts, 1);
        const record = await env.files.get(saved.id, ctx);
        assert.equal(record.description?.status, 'done');
        assert.ok(
          (record.description?.tags.length ?? 0) > 0,
          'tags are stored before the description is done',
        );
        const sqlite = db(env);
        const embedded = sqlite
          .prepare(
            'SELECT COUNT(*) AS n FROM filevora_asset_embeddings WHERE asset_id = ?',
          )
          .get(saved.id) as { n: number };
        sqlite.close();
        assert.ok(embedded.n >= 1, 'the embedding is stored before done');
      });
    },
  );

  test(
    label(
      'a custom preset that publishes "optimized" still describes the asset',
    ),
    async () => {
      await withEnv(
        mode,
        {
          presets: {
            crisp: {
              family: 'image',
              version: 'optimized',
              operations: [{ op: 'image.resize', width: 1 }],
            },
          },
        },
        async (env) => {
          const saved = await upload(env, samplePng(), {
            filename: 'dot.png',
            mimeType: 'image/png',
            describe: true,
            preset: 'crisp',
          });
          const final = await settled(env, saved.id);
          assert.equal(final.status, 'done');
          assert.equal(final.state, 'ready');
          assert.equal(env.control.attempts, 1);
          // The description is made from the optimized rendition, not the original PNG.
          assert.deepEqual(env.gemini.describeCalls, ['image/webp']);
        },
      );
    },
  );

  test(
    label('a custom preset without "optimized" describes the original'),
    async () => {
      await withEnv(
        mode,
        {
          presets: {
            badge: {
              family: 'image',
              operations: [{ op: 'image.resize', width: 1 }],
            },
          },
        },
        async (env) => {
          const saved = await upload(env, samplePng(), {
            filename: 'dot.png',
            mimeType: 'image/png',
            describe: true,
            preset: 'badge',
          });
          const final = await settled(env, saved.id);
          assert.equal(final.status, 'done');
          assert.equal(env.control.attempts, 1);
        },
      );
    },
  );

  test(label('a document that needs no processing is described'), async () => {
    await withEnv(mode, {}, async (env) => {
      const saved = await upload(
        env,
        new TextEncoder().encode('Quarterly invoice with VAT.'),
        { filename: 'invoice.csv', mimeType: 'text/csv', describe: true },
      );
      const final = await settled(env, saved.id);
      assert.equal(final.status, 'done');
      assert.equal(env.control.attempts, 1);
    });
  });

  test(label('a merged PDF and split pieces are described'), async () => {
    await withEnv(mode, {}, async (env) => {
      const a = await upload(env, await samplePdf(), {
        filename: 'a.pdf',
        mimeType: 'application/pdf',
        describe: false,
      });
      const b = await upload(env, await samplePdf(), {
        filename: 'b.pdf',
        mimeType: 'application/pdf',
        describe: false,
      });
      const merged = await env.files.mergePdfs([a.id, b.id], ctx, true);
      assert.equal((await settled(env, merged.fileId)).status, 'done');
      assert.equal(env.control.attempts, 1);
      const split = await env.files.splitPdf(
        merged.fileId,
        [[1, 1]],
        ctx,
        true,
      );
      assert.equal(split.fileIds.length, 1);
      const piece = split.fileIds[0] as string;
      assert.equal((await settled(env, piece)).status, 'done');
      assert.equal(env.control.attempts, 2);
    });
  });

  test(
    label('a transform that replaces the original describes a pending asset'),
    async () => {
      await withEnv(mode, {}, async (env) => {
        const saved = await upload(env, samplePng(), {
          filename: 'dot.png',
          mimeType: 'image/png',
          describe: false,
        });
        assert.equal(env.control.attempts, 0);
        await waitFor('upload processing', async () =>
          (await snapshot(env, saved.id)).terminal ? true : false,
        );
        setPending(env, saved.id);
        await env.files.transform(
          saved.id,
          { operations: [{ op: 'image.resize', width: 1 }], replace: true },
          ctx,
        );
        const final = await settled(env, saved.id);
        assert.equal(final.status, 'done');
        assert.equal(final.state, 'ready');
        assert.equal(env.control.attempts, 1);
      });
    },
  );

  test(
    label('an asset that did not ask for a description reports none'),
    async () => {
      await withEnv(mode, {}, async (env) => {
        const saved = await upload(env, samplePng(), {
          filename: 'dot.png',
          mimeType: 'image/png',
          describe: false,
        });
        const final = await waitFor('ready', async () => {
          const current = await snapshot(env, saved.id);
          return current.terminal ? current : false;
        });
        assert.equal(final.description, undefined);
        assert.equal('description' in final, false);
        await sleep(200);
        assert.equal(env.control.attempts, 0);
      });
    },
  );

  test(
    label('a failed description never changes the processing state'),
    async () => {
      await withEnv(mode, {}, async (env) => {
        env.control.failDescribe = true;
        const saved = await upload(env, samplePng(), {
          filename: 'dot.png',
          mimeType: 'image/png',
          describe: true,
        });
        const final = await settledSnapshot(env, saved.id);
        assert.deepEqual(final.description, {
          status: 'failed',
          terminal: true,
          errorCode: 'DESCRIPTION_FAILED',
        });
        assert.equal(final.state, 'ready');
        assert.equal(final.terminal, true);
        assert.equal(final.errorCode, undefined);
        assert.ok(final.versions?.thumbnail, 'processing output is intact');
        const text = JSON.stringify(final);
        assert.equal(text.includes('test-key'), false);
        assert.equal(text.includes(RAW_PROVIDER_MESSAGE), false);
        const record = await env.files.get(saved.id, ctx);
        assert.equal(record.processingState, 'ready');
        assert.equal(record.description?.status, 'failed');
        assert.equal(
          record.description?.error,
          'The description failed. The asset itself is stored and processed normally.',
        );
        assert.equal(
          record.description?.error?.includes(RAW_PROVIDER_MESSAGE),
          false,
        );
        assert.equal(record.description?.error?.includes('test-key'), false);
      });
    },
  );

  test(
    label(
      'triggering twice while one description is running calls Gemini once',
    ),
    async () => {
      await withEnv(mode, {}, async (env) => {
        const saved = await upload(env, samplePng(), {
          filename: 'dot.png',
          mimeType: 'image/png',
          describe: false,
        });
        env.control.delayMs = 250;
        await Promise.all([
          env.files.describeFile(saved.id, ctx),
          env.files.describeFile(saved.id, ctx),
        ]);
        assert.equal((await settled(env, saved.id)).status, 'done');
        await sleep(400);
        assert.equal(env.control.attempts, 1);
      });
    },
  );

  test(
    label('a retrigger after a finished description runs it again'),
    async () => {
      await withEnv(mode, {}, async (env) => {
        const saved = await upload(env, samplePng(), {
          filename: 'dot.png',
          mimeType: 'image/png',
          describe: true,
        });
        await settled(env, saved.id);
        assert.equal(env.control.attempts, 1);
        // Retrigger right after `done`: the finished job may still be
        // completing in BullMQ (and the preset may still be publishing
        // later versions). Neither may swallow the second run.
        await env.files.describeFile(saved.id, ctx);
        await waitFor(
          'second run',
          async () =>
            env.control.attempts === 2 &&
            (await describeStatus(env, saved.id)) === 'done',
        );
      });
    },
  );

  test(label('an asset the scanner rejects never reaches Gemini'), async () => {
    await withEnv(
      mode,
      {
        safety: {
          scanner: {
            async scan() {
              return 'infected';
            },
          },
        },
      },
      async (env) => {
        const saved = await upload(
          env,
          new TextEncoder().encode('infected bytes'),
          { filename: 'bad.csv', mimeType: 'text/csv', describe: true },
        );
        assert.equal(saved.processingState, 'quarantined');
        await sleep(400);
        assert.equal(env.control.attempts, 0);
        const current = await snapshot(env, saved.id);
        assert.equal(current.state, 'quarantined');
        assert.equal(current.terminal, true);
        assert.equal(current.errorCode, 'MALWARE_DETECTED');
      },
    );
  });
}

test('a video recipe describes the asset (sync)', async () => {
  await withEnv('sync', {}, async (env) => {
    const saved = await upload(env, await sampleMp4(), {
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
      describe: false,
    });
    await waitFor('video ready', async () =>
      (await snapshot(env, saved.id)).terminal ? true : false,
    );
    setPending(env, saved.id);
    await env.files.process(
      saved.id,
      {
        transforms: [{ kind: 'video.trim', startSeconds: 0, endSeconds: 0.4 }],
      },
      ctx,
    );
    const final = await settled(env, saved.id);
    assert.equal(final.status, 'done');
  });
});

async function readEvents(
  response: Response,
  limitMs = 20_000,
  onEvent?: (event: Snapshot) => void,
): Promise<Array<Snapshot>> {
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const events: Snapshot[] = [];
  let buffer = '';
  const until = Date.now() + limitMs;
  for (;;) {
    const remaining = until - Date.now();
    if (remaining <= 0) {
      await reader.cancel();
      throw new Error('The progress stream did not close in time.');
    }
    const chunk = await Promise.race([
      reader.read(),
      sleep(remaining).then(() => undefined),
    ]);
    if (!chunk) continue;
    if (chunk.done) return events;
    buffer += decoder.decode(chunk.value, { stream: true });
    let cut = buffer.indexOf('\n\n');
    while (cut !== -1) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const line = block
        .split('\n')
        .find((entry) => entry.startsWith('data: '));
      if (line) {
        const event = JSON.parse(line.slice(6)) as Snapshot;
        events.push(event);
        onEvent?.(event);
      }
      cut = buffer.indexOf('\n\n');
    }
  }
}

function handlerFor(files: Files) {
  return createFilesHandler({
    files,
    async authenticate() {
      return principal;
    },
    async authorize() {
      return true;
    },
    async policy() {
      return {};
    },
  });
}

test('SSE stays open until the description is terminal, then closes', async () => {
  await withEnv('inline', {}, async (env) => {
    // Hold the description until the stream has shown it pending, so a fast
    // description cannot finish before the client connects.
    let release: () => void = () => {};
    env.control.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const saved = await upload(env, samplePng(), {
      filename: 'dot.png',
      mimeType: 'image/png',
      describe: true,
    });
    const response = await handlerFor(env.files)(
      new Request(`http://app.local/files/${saved.id}/progress`, {
        headers: { accept: 'text/event-stream' },
      }),
    );
    const events = await readEvents(response, 20_000, (event) => {
      if (event.terminal && event.description?.terminal === false) release();
    });
    const last = events.at(-1);
    assert.equal(last?.description?.terminal, true);
    assert.equal(last?.description?.status, 'done');
    const processingDone = events.find(
      (event) => event.terminal && event.description?.terminal === false,
    );
    assert.ok(processingDone, JSON.stringify(events));
    assert.equal(processingDone.state, 'ready');
    assert.equal(processingDone.description?.status, 'pending');
    assert.equal(processingDone.description?.errorCode, undefined);
  });
});

test('SSE reports a failed description and then closes', async () => {
  await withEnv('inline', {}, async (env) => {
    env.control.failDescribe = true;
    const saved = await upload(env, samplePng(), {
      filename: 'dot.png',
      mimeType: 'image/png',
      describe: true,
    });
    const response = await handlerFor(env.files)(
      new Request(`http://app.local/files/${saved.id}/progress`, {
        headers: { accept: 'text/event-stream' },
      }),
    );
    const events = await readEvents(response);
    const last = events.at(-1);
    assert.deepEqual(last?.description, {
      status: 'failed',
      terminal: true,
      errorCode: 'DESCRIPTION_FAILED',
    });
    assert.equal(last?.state, 'ready');
  });
});

test('SSE for an asset without a description closes at the processing terminal event', async () => {
  await withEnv('inline', {}, async (env) => {
    const saved = await upload(env, samplePng(), {
      filename: 'dot.png',
      mimeType: 'image/png',
      describe: false,
    });
    const response = await handlerFor(env.files)(
      new Request(`http://app.local/files/${saved.id}/progress`, {
        headers: { accept: 'text/event-stream' },
      }),
    );
    const events = await readEvents(response, 8000);
    const last = events.at(-1);
    assert.equal(last?.terminal, true);
    assert.equal(last?.state, 'ready');
    assert.equal(last?.description, undefined);
  });
});

test('SSE stops waiting for a description that can no longer run', async () => {
  await withEnv('inline', {}, async (env) => {
    const saved = await upload(env, samplePng(), {
      filename: 'dot.png',
      mimeType: 'image/png',
      describe: false,
    });
    await waitFor('ready', async () =>
      (await snapshot(env, saved.id)).terminal ? true : false,
    );
    const sqlite = db(env);
    sqlite
      .prepare(
        `UPDATE filevora_assets SET processing_state = 'failed', describe_requested = 1,
         description_status = 'pending' WHERE id = ?`,
      )
      .run(saved.id);
    sqlite.close();
    const current = await snapshot(env, saved.id);
    assert.equal(current.state, 'failed');
    assert.equal(current.description?.status, 'pending');
    assert.equal(current.description?.terminal, true);
    const response = await handlerFor(env.files)(
      new Request(`http://app.local/files/${saved.id}/progress`, {
        headers: { accept: 'text/event-stream' },
      }),
    );
    const events = await readEvents(response, 8000);
    assert.equal(events.at(-1)?.state, 'failed');
  });
});

test('the JSON progress snapshot reports the description while it is pending', async () => {
  await withEnv('inline', {}, async (env) => {
    // Hold the description request until both reads below have run. The
    // description starts as soon as the optimized copy exists, so a fixed
    // delay raced processing: under load processing outlived the delay, the
    // description finished first, and "processing done, description pending"
    // never happened.
    let release: () => void = () => {};
    env.control.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const saved = await upload(env, samplePng(), {
        filename: 'dot.png',
        mimeType: 'image/png',
        describe: true,
      });
      const pending = await waitFor(
        'processing done, description pending',
        async () => {
          const current = await snapshot(env, saved.id);
          return current.terminal && current.description?.terminal === false
            ? current
            : false;
        },
        30_000,
      );
      assert.deepEqual(pending.description, {
        status: 'pending',
        terminal: false,
      });
      const response = await handlerFor(env.files)(
        new Request(`http://app.local/files/${saved.id}/progress`, {
          headers: { accept: 'application/json' },
        }),
      );
      const body = (await response.json()) as Snapshot;
      assert.equal(body.terminal, true);
      assert.deepEqual(body.description, {
        status: 'pending',
        terminal: false,
      });
      release();
      const final = await settledSnapshot(env, saved.id);
      assert.deepEqual(final.description, { status: 'done', terminal: true });
      assert.equal(env.control.attempts, 1);
    } finally {
      release();
    }
  });
});

test('webhooks announce description.completed and keep the existing events', async () => {
  await withEnv(
    'inline',
    {},
    async (env) => {
      const hook = env.hook as Hook;
      const saved = await upload(env, samplePng(), {
        filename: 'dot.png',
        mimeType: 'image/png',
        describe: true,
      });
      await waitFor('webhooks', async () =>
        hook.events.some((event) => event.event === 'description.completed')
          ? true
          : false,
      );
      const names = hook.events.map((event) => event.event);
      assert.ok(names.includes('upload.completed'));
      assert.ok(names.includes('processing.completed'));
      const done = hook.events.find(
        (event) => event.event === 'description.completed',
      );
      assert.equal(done?.body.fileId, saved.id);
      assert.deepEqual(done?.body.description, {
        status: 'done',
        terminal: true,
      });
      assert.equal(names.includes('description.failed'), false);
      // The description can finish before processing does. The other events keep their meaning.
      await waitFor('processing.completed', async () =>
        hook.events.find((event) => event.event === 'processing.completed'),
      );
      const processing = hook.events.find(
        (event) => event.event === 'processing.completed',
      );
      assert.equal(processing?.body.state, 'ready');
      assert.equal(processing?.body.terminal, true);
      assert.equal(
        names.filter((name) => name === 'description.completed').length,
        1,
      );
    },
    { webhook: true },
  );
});

test('webhooks announce description.failed with a safe error code', async () => {
  await withEnv(
    'inline',
    {},
    async (env) => {
      const hook = env.hook as Hook;
      env.control.failDescribe = true;
      const saved = await upload(env, samplePng(), {
        filename: 'dot.png',
        mimeType: 'image/png',
        describe: true,
      });
      await waitFor('failure webhook', async () =>
        hook.events.some((event) => event.event === 'description.failed')
          ? true
          : false,
      );
      const failed = hook.events.find(
        (event) => event.event === 'description.failed',
      );
      assert.equal(failed?.body.fileId, saved.id);
      assert.deepEqual(failed?.body.description, {
        status: 'failed',
        terminal: true,
        errorCode: 'DESCRIPTION_FAILED',
      });
      const raw = JSON.stringify(failed?.body);
      assert.equal(raw.includes('test-key'), false);
      assert.equal(raw.includes(RAW_PROVIDER_MESSAGE), false);
      await waitFor('processing.completed', async () =>
        hook.events.find((event) => event.event === 'processing.completed'),
      );
      const names = hook.events.map((event) => event.event);
      assert.equal(names.includes('processing.failed'), false);
      assert.equal(names.includes('description.completed'), false);
      const processing = hook.events.find(
        (event) => event.event === 'processing.completed',
      );
      assert.equal(processing?.body.state, 'ready');
    },
    { webhook: true },
  );
});

test('an asset without a description sends no description webhook', async () => {
  await withEnv(
    'inline',
    {},
    async (env) => {
      const hook = env.hook as Hook;
      await upload(env, samplePng(), {
        filename: 'dot.png',
        mimeType: 'image/png',
        describe: false,
      });
      await waitFor('processing webhook', async () =>
        hook.events.some((event) => event.event === 'processing.completed')
          ? true
          : false,
      );
      await sleep(300);
      assert.equal(
        hook.events.some((event) => event.event.startsWith('description.')),
        false,
      );
      for (const event of hook.events) {
        assert.equal('description' in event.body, false);
      }
    },
    { webhook: true },
  );
});
