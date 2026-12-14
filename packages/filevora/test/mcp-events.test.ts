import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  currentEventOrigin,
  runWithEventOrigin,
} from '../dist/events/origin.js';
import { createFilesHandler } from '../dist/http/index.js';
import { createFilesMcpHandler } from '../dist/mcp/index.js';
import type { Files } from '../dist/server/index.js';
import { sampleMp4 } from '../dist/testing/index.js';
import { runWorker } from '../dist/worker/index.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack } from './local-stack.ts';
import { connectHttpHandler, firstText } from './mcp-helpers.ts';
import { PNG, uploadPng } from './usage-helpers.ts';

/**
 * 1.6.0 step 06 (D13): events written while an MCP call runs carry
 * `payload.via = 'mcp'` in the stored log (list_events, GET /events,
 * replay input); the same mutation through the HTTP adapter or the service
 * has no `via`. Webhook bodies are unchanged (no `via`). The origin is
 * request-scoped (AsyncLocalStorage), so interleaved MCP and HTTP calls do
 * not mix.
 */

const T = {
  timeout: 120_000,
  skip: !process.env.REDIS_URL && 'needs REDIS_URL',
};

type ToolResult = {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/** An executable "ffmpeg" that always fails, so a video upload leaves a failed job. */
function failingFfmpeg(dir: string): string {
  const script = path.join(dir, 'ffmpeg');
  writeFileSync(
    script,
    '#!/bin/sh\necho "ffmpeg: not installed" >&2\nexit 127\n',
  );
  chmodSync(script, 0o755);
  return script;
}

async function uploadMp4(
  files: Files,
  principal: { id: string; tenantId: string },
) {
  const bytes = await sampleMp4();
  const ctx = { principal };
  const session = await files.createUpload(
    { filename: 'clip.mp4', mimeType: 'video/mp4', bytes: bytes.byteLength },
    ctx,
  );
  for (let offset = 0, part = 1; offset < bytes.byteLength; part += 1) {
    const end = Math.min(offset + session.partSize, bytes.byteLength);
    await files.writePart(session.id, part, bytes.subarray(offset, end), ctx);
    offset = end;
  }
  return files.completeUpload(session.id, {}, ctx);
}

test('the event origin is request-scoped', async () => {
  assert.equal(currentEventOrigin(), undefined);
  const seen: Array<string | undefined> = [];
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  const inside = runWithEventOrigin('mcp', async () => {
    await gate;
    seen.push(currentEventOrigin());
  });
  // Work started outside, while the MCP call is suspended, has no origin.
  const outside = (async () => {
    await Promise.resolve();
    seen.push(currentEventOrigin());
    open();
  })();
  await Promise.all([inside, outside]);
  assert.deepEqual(seen, [undefined, 'mcp']);
  assert.equal(currentEventOrigin(), undefined);
});

test(
  'MCP mutations log via: mcp; HTTP mutations do not; webhooks are unchanged',
  T,
  async () => {
    const received: Array<{ event: string; body: Record<string, unknown> }> =
      [];
    const hook = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += String(chunk)));
      req.on('end', () => {
        received.push({
          event: String(req.headers['x-filevora-event']),
          body: JSON.parse(body) as Record<string, unknown>,
        });
        res.statusCode = 200;
        res.end('ok');
      });
    });
    await new Promise<void>((resolve) => hook.listen(0, '127.0.0.1', resolve));
    const hookPort = (hook.address() as AddressInfo).port;
    const origin = http.createServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': String(PNG.byteLength),
      });
      res.end(PNG);
    });
    await new Promise<void>((resolve) =>
      origin.listen(0, '127.0.0.1', resolve),
    );
    const originPort = (origin.address() as AddressInfo).port;
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-events-'));
    const stack = await startLocalStack(dir, {
      processing: {
        mode: 'sync',
        spawn: 'never',
        ffmpegPath: failingFfmpeg(dir),
      },
      trash: { enabled: true, retentionDays: 30 },
      upload: { chunkBytes: 256 * 1024 },
      remote: {
        allowPrivate: true,
        allowedPorts: [originPort],
        timeoutMs: 30_000,
      },
      webhooks: {
        allowLoopback: true,
        url: `http://127.0.0.1:${hookPort}/hook`,
        secret: `whsec_${randomUUID()}`,
      },
    });
    const files = stack.files;
    const principal = {
      id: `p-${randomUUID()}`,
      tenantId: `t-${randomUUID()}`,
    };
    const ctx = { principal };
    const mcp = createFilesMcpHandler({
      files,
      authenticate: async () => principal,
      authorize: async () => true,
      policy: async () => ({}),
      scopes: ['read', 'write'],
    });
    const rest = createFilesHandler({
      files,
      authenticate: async () => principal,
      authorize: async () => true,
      policy: async () => ({}),
    });
    const { client, close } = await connectHttpHandler(mcp, 'x');
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = (await client.callTool({
        name,
        arguments: args,
      })) as ToolResult;
      assert.notEqual(result.isError, true, `${name}: ${firstText(result)}`);
      return result;
    };
    try {
      const viaMcp = await uploadPng(files, principal, { filename: 'a.png' });
      const viaHttp = await uploadPng(files, principal, { filename: 'b.png' });
      const viaService = await uploadPng(files, principal, {
        filename: 'c.png',
      });

      // Interleaved: the MCP trash and the HTTP trash run at the same time.
      await Promise.all([
        call('trash_file', { fileId: viaMcp.id }),
        rest(
          new Request(`http://app.local/files/${viaHttp.id}/trash`, {
            method: 'POST',
          }),
        ).then((response) => assert.equal(response.status, 200)),
      ]);
      await files.trash(viaService.id, ctx);

      // import_from_url and retry_job through MCP.
      const imported = await call('import_from_url', {
        url: `http://127.0.0.1:${originPort}/dot.png`,
        wait: true,
      });
      const importedId = (imported.structuredContent?.file as { id: string })
        .id;
      const video = await uploadMp4(files, principal);
      const failed = await files.listJobs(ctx, {
        fileId: video.id,
        state: 'failed',
      });
      assert.ok(failed.items.length >= 1, 'a failed job exists');
      await call('retry_job', { jobId: failed.items[0]!.id });

      const eventsOf = async (fileId: string) =>
        (await files.listEvents(ctx, { fileId })).events;
      const trashed = async (fileId: string) =>
        (await eventsOf(fileId)).find(
          (event) => event.type === 'file.trashed',
        )!;

      const mcpTrash = await trashed(viaMcp.id);
      assert.equal(mcpTrash.actor, principal.id);
      assert.equal(mcpTrash.payload.via, 'mcp');
      assert.equal(
        Object.hasOwn((await trashed(viaHttp.id)).payload, 'via'),
        false,
      );
      assert.equal(
        Object.hasOwn((await trashed(viaService.id)).payload, 'via'),
        false,
      );
      // The upload events of the three files were written outside MCP.
      for (const id of [viaMcp.id, viaHttp.id, viaService.id]) {
        const completed = (await eventsOf(id)).find(
          (event) => event.type === 'upload.completed',
        );
        assert.ok(completed);
        assert.equal(Object.hasOwn(completed.payload, 'via'), false);
      }
      // Every event the MCP import wrote inside the call carries via.
      const importEvents = await eventsOf(importedId);
      assert.ok(importEvents.length >= 1);
      for (const event of importEvents) {
        assert.equal(event.payload.via, 'mcp', event.type);
      }
      // Without wait the download may finish after the call returned (in this
      // process): the import task keeps the call's origin.
      const later = await call('import_from_url', {
        url: `http://127.0.0.1:${originPort}/dot.png`,
      });
      const laterId = (later.structuredContent?.file as { id: string }).id;
      const types = new Set(importEvents.map((event) => event.type));
      let laterEvents = await eventsOf(laterId);
      for (let i = 0; i < 200 && laterEvents.length < types.size; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        laterEvents = await eventsOf(laterId);
      }
      assert.deepEqual(new Set(laterEvents.map((event) => event.type)), types);
      for (const event of laterEvents) {
        assert.equal(event.payload.via, 'mcp', event.type);
      }
      const retried = (await eventsOf(video.id)).find(
        (event) => event.type === 'job.retried',
      );
      assert.ok(retried);
      assert.equal(retried.payload.via, 'mcp');
      assert.equal(retried.actor, principal.id);

      // GET /events (the HTTP adapter) shows the same field.
      const listed = (await (
        await rest(
          new Request(
            `http://app.local/events?fileId=${encodeURIComponent(viaMcp.id)}`,
          ),
        )
      ).json()) as {
        events: Array<{ type: string; payload: { via?: string } }>;
      };
      assert.equal(
        listed.events.find((event) => event.type === 'file.trashed')?.payload
          .via,
        'mcp',
      );

      // Webhooks: deliver what was queued; same eventId, body without via.
      const options = workerConfigOptions(files.config);
      await runWorker({
        options: {
          ...options,
          processing: { ...options.processing, mode: 'worker', spawn: 'never' },
        },
        maxIdleMs: 800,
      });
      const delivered = received.find(
        (item) =>
          item.event === 'file.trashed' && item.body.fileId === viaMcp.id,
      );
      assert.ok(delivered, 'the MCP trash was delivered');
      assert.equal(delivered.body.eventId, mcpTrash.id);
      assert.ok(received.length >= 3);
      for (const item of received) {
        assert.equal(
          JSON.stringify(item.body).includes('"via"'),
          false,
          `${item.event} body has no via`,
        );
      }
    } finally {
      await close();
      await mcp.close();
      await files.close();
      await stack.closeEmulator();
      await new Promise<void>((resolve) => hook.close(() => resolve()));
      await new Promise<void>((resolve) => origin.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
