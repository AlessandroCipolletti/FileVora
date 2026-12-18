import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createFilesHandler } from '../dist/http/index.js';
import { MCP_REMOVED_ARGUMENT_HINT } from '../dist/mcp/catalog.js';
import type { McpAuthorizeInput } from '../dist/mcp/types.js';
import { reopenLocalFiles, startLocalStack } from './local-stack.ts';
import {
  connectInProcess,
  firstText,
  spawnMcpStdio,
  stackEnv,
} from './mcp-helpers.ts';
import { uploadPng } from './usage-helpers.ts';
import {
  errorCode,
  failedJobId,
  failingFfmpeg,
  type FileJson,
  OPERATIONS,
  PRINCIPAL,
  runtimeFor,
  T,
  type ToolResult,
  untouchableFiles,
  uploadMp4,
  WRITE_TOOLS,
  writeCalls,
  type WriteTool,
} from './mcp-tools-write-helpers.ts';

test(
  'HTTP parity: authorize operations, deny leaves no change, error codes without public files or a Gemini key',
  T,
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-write-http-'));
    const stack = await startLocalStack(dir, {
      processing: {
        mode: 'sync',
        spawn: 'never',
        ffmpegPath: failingFfmpeg(dir),
      },
      upload: { chunkBytes: 256 * 1024 },
    });
    const files = stack.files;
    const ctx = { principal: PRINCIPAL };
    let allow = true;
    const mcpOps: Array<{ tool: string; operation: string }> = [];
    const authorize = (input: McpAuthorizeInput): boolean => {
      mcpOps.push({ tool: input.tool, operation: input.operation });
      return allow;
    };
    const httpOps: string[] = [];
    const handler = createFilesHandler({
      files,
      authenticate: async () => PRINCIPAL,
      authorize: async ({ operation }) => {
        httpOps.push(operation);
        return allow;
      },
      policy: async () => ({}),
    });
    const http = async (
      method: string,
      url: string,
      body?: unknown,
    ): Promise<{ status: number; code?: string }> => {
      const response = await handler(
        new Request(`http://app.local${url}`, {
          method,
          ...(body !== undefined
            ? {
                body: JSON.stringify(body),
                headers: { 'content-type': 'application/json' },
              }
            : {}),
        }),
      );
      const json = (await response.json()) as { code?: string };
      return { status: response.status, code: json.code };
    };
    const mcp = await connectInProcess(runtimeFor(files, { authorize }));
    const call = async (
      name: string,
      args: Record<string, unknown>,
    ): Promise<ToolResult> =>
      (await mcp.client.callTool({ name, arguments: args })) as ToolResult;
    try {
      const file = await files.createTextFile(
        { text: 'parity body', attrs: { keep: 'me' } },
        ctx,
      );
      await files.addTags(file.id, [{ tag: 'keep' }], ctx);
      const clip = await uploadMp4(files, PRINCIPAL);
      const jobId = await failedJobId(files, PRINCIPAL, clip.id);

      // Deny: every write tool is FORBIDDEN and nothing changes.
      allow = false;
      const snapshot = async () => {
        const record = await files.get(file.id, ctx, {
          detailed: true,
          includeTrashed: true,
        });
        return JSON.stringify({
          tags: record.tags,
          attrs: record.attrs,
          visibility: record.visibility,
          trashedAt: record.trashedAt ?? null,
          description: record.description ?? null,
          updatedAt: record.updatedAt,
        });
      };
      const before = await snapshot();
      const countBefore = (await files.list({}, ctx)).items.length;
      const jobsBefore = (await files.listJobs(ctx, {})).items.length;
      const eventsBefore = (await files.listEvents(ctx, {})).events.length;
      const calls = writeCalls(file.id, jobId);
      for (const name of WRITE_TOOLS) {
        const result = await call(name, calls[name]);
        assert.equal(result.isError, true, name);
        assert.equal(errorCode(result), 'FORBIDDEN', name);
      }
      assert.equal(await snapshot(), before);
      assert.equal((await files.list({}, ctx)).items.length, countBefore);
      assert.equal((await files.listJobs(ctx, {})).items.length, jobsBefore);
      assert.equal(
        (await files.listEvents(ctx, {})).events.length,
        eventsBefore,
      );
      // The operations the MCP tools asked for, one per call.
      assert.deepEqual(
        Object.fromEntries(mcpOps.map((item) => [item.tool, item.operation])),
        OPERATIONS,
      );
      assert.equal(mcpOps.length, WRITE_TOOLS.length);

      // The operations the HTTP routes ask for (denied, so nothing changes).
      const routes: Record<WriteTool, Array<[string, string, unknown?]>> = {
        create_text_file: [['POST', '/files/text', { text: 'x' }]],
        set_tags: [
          ['PUT', `/files/${file.id}/tags`, { tags: [{ tag: 'a' }] }],
          ['POST', `/files/${file.id}/tags`, { tags: [{ tag: 'a' }] }],
          ['DELETE', `/files/${file.id}/tags`, { tags: [{ tag: 'a' }] }],
        ],
        set_attrs: [
          ['PATCH', `/files/${file.id}/attrs`, { attrs: { a: 'b' } }],
          ['PUT', `/files/${file.id}/attrs`, { attrs: { a: 'b' } }],
        ],
        set_visibility: [
          ['PUT', `/files/${file.id}/visibility`, { visibility: 'private' }],
        ],
        trash_file: [['POST', `/files/${file.id}/trash`]],
        restore_file: [['POST', `/files/${file.id}/restore`]],
        retry_job: [['POST', `/jobs/${jobId}/retry`]],
        describe_file: [['POST', `/files/${file.id}/describe`]],
      };
      for (const name of WRITE_TOOLS) {
        for (const [method, url, body] of routes[name]) {
          httpOps.length = 0;
          const response = await http(method, url, body);
          assert.equal(response.status, 403, `${method} ${url}`);
          assert.equal(response.code, 'FORBIDDEN');
          assert.deepEqual(httpOps, [OPERATIONS[name]], `${method} ${url}`);
        }
      }
      assert.equal(await snapshot(), before);
      allow = true;

      // Error-code parity with the HTTP routes on this server (no public
      // files, no Gemini key).
      const publicMcp = await call('set_visibility', {
        fileId: file.id,
        visibility: 'public',
      });
      const publicHttp = await http('PUT', `/files/${file.id}/visibility`, {
        visibility: 'public',
      });
      assert.equal(publicHttp.status, 403);
      assert.equal(errorCode(publicMcp), publicHttp.code);
      assert.equal(errorCode(publicMcp), 'FORBIDDEN');
      const publicText = await call('create_text_file', {
        text: 'x',
        visibility: 'public',
      });
      assert.equal(errorCode(publicText), 'FORBIDDEN');

      // Quota: the host policy's quota applies to create_text_file as to
      // POST /files/text (same code), and nothing is created.
      const quotaPolicy = async () => ({ tenantQuotaBytes: 1 });
      const quotaMcp = await connectInProcess(
        runtimeFor(files, { policy: quotaPolicy }),
      );
      try {
        const countBeforeQuota = (await files.list({}, ctx)).items.length;
        const overMcp = (await quotaMcp.client.callTool({
          name: 'create_text_file',
          arguments: { text: 'over the quota' },
        })) as ToolResult;
        const quotaHandler = createFilesHandler({
          files,
          authenticate: async () => PRINCIPAL,
          authorize: async () => true,
          policy: quotaPolicy,
        });
        const overHttp = await quotaHandler(
          new Request('http://app.local/files/text', {
            method: 'POST',
            body: JSON.stringify({ text: 'over the quota' }),
            headers: { 'content-type': 'application/json' },
          }),
        );
        const overHttpCode = ((await overHttp.json()) as { code?: string })
          .code;
        assert.equal(errorCode(overMcp), 'QUOTA_EXCEEDED');
        assert.equal(errorCode(overMcp), overHttpCode);
        assert.equal(
          (await files.list({}, ctx)).items.length,
          countBeforeQuota,
        );
      } finally {
        await quotaMcp.close();
      }

      const describeMcp = await call('describe_file', { fileId: file.id });
      const describeHttp = await http('POST', `/files/${file.id}/describe`);
      assert.equal(describeMcp.isError, true);
      assert.equal(errorCode(describeMcp), 'DESCRIPTION_NOT_CONFIGURED');
      assert.equal(errorCode(describeMcp), describeHttp.code);
      assert.deepEqual(
        (
          describeMcp.structuredContent as {
            error: { details?: Record<string, unknown> };
          }
        ).error.details,
        { descriptionsReady: false },
      );

      const missingMcp = await call('trash_file', { fileId: 'file_missing' });
      const missingHttp = await http('POST', '/files/file_missing/trash');
      assert.equal(errorCode(missingMcp), missingHttp.code);
      assert.equal(errorCode(missingMcp), 'FILE_NOT_FOUND');

      // Trash twice and restore of a live file: same outcome as HTTP (200).
      assert.notEqual(
        (await call('restore_file', { fileId: file.id })).isError,
        true,
      );
      assert.equal(
        (await http('POST', `/files/${file.id}/restore`)).status,
        200,
      );
      assert.notEqual(
        (await call('trash_file', { fileId: file.id })).isError,
        true,
      );
      assert.notEqual(
        (await call('trash_file', { fileId: file.id })).isError,
        true,
      );
      assert.equal((await http('POST', `/files/${file.id}/trash`)).status, 200);

      // A job of a trashed file, and a succeeded job: JOB_NOT_RETRYABLE on
      // both paths; an unknown job: the same not-found code.
      await files.trash(clip.id, ctx);
      const trashedMcp = await call('retry_job', { jobId });
      const trashedHttp = await http('POST', `/jobs/${jobId}/retry`);
      assert.equal(errorCode(trashedMcp), 'JOB_NOT_RETRYABLE');
      assert.equal(errorCode(trashedMcp), trashedHttp.code);
      await files.restore(clip.id, ctx);
      const png = await uploadPng(files, PRINCIPAL, { filename: 'p.png' });
      const done = await files.listJobs(ctx, {
        fileId: png.id,
        state: 'succeeded',
      });
      assert.ok(done.items.length >= 1, 'a succeeded job exists');
      const doneMcp = await call('retry_job', { jobId: done.items[0]!.id });
      const doneHttp = await http('POST', `/jobs/${done.items[0]!.id}/retry`);
      assert.equal(errorCode(doneMcp), 'JOB_NOT_RETRYABLE');
      assert.equal(errorCode(doneMcp), doneHttp.code);
      const unknownMcp = await call('retry_job', { jobId: 'job_missing' });
      const unknownHttp = await http('POST', '/jobs/job_missing/retry');
      assert.equal(errorCode(unknownMcp), unknownHttp.code);
      assert.equal(errorCode(unknownMcp), 'NOT_FOUND');
      assert.notEqual((await call('retry_job', { jobId })).isError, true);
    } finally {
      await mcp.close();
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'identity: without one, every write tool is MCP_IDENTITY_REQUIRED; a deny or a missing identity never reaches the service',
  T,
  async () => {
    const mcp = await connectInProcess(
      runtimeFor(untouchableFiles(), { identity: null }),
    );
    try {
      const calls = writeCalls('file_x', 'job_x');
      for (const name of WRITE_TOOLS) {
        const result = (await mcp.client.callTool({
          name,
          arguments: calls[name],
        })) as ToolResult;
        assert.equal(result.isError, true, name);
        assert.equal(errorCode(result), 'MCP_IDENTITY_REQUIRED', name);
        // Identity arguments are refused before the identity rule.
        for (const removed of ['tenantId', 'ownerId', 'env']) {
          const refused = (await mcp.client.callTool({
            name,
            arguments: { ...calls[name], [removed]: 'value-never-echoed-9' },
          })) as ToolResult;
          assert.equal(refused.isError, true, `${name} ${removed}`);
          const text = firstText(refused);
          assert.ok(text.includes(`${removed} is not accepted.`), text);
          assert.ok(text.includes(MCP_REMOVED_ARGUMENT_HINT), text);
          assert.ok(!text.includes('value-never-echoed-9'), text);
        }
      }
    } finally {
      await mcp.close();
    }
    // A deny happens before any service method runs: no file, tag, attr,
    // job, event, quota reservation, or usage-cache bump can follow it.
    const denied: string[] = [];
    const denyAll = await connectInProcess(
      runtimeFor(untouchableFiles(), {
        authorize: (input) => {
          denied.push(input.operation);
          return false;
        },
        policy: () => {
          throw new Error('policy must not run after a deny');
        },
      }),
    );
    try {
      const calls = writeCalls('file_x', 'job_x');
      for (const name of WRITE_TOOLS) {
        const result = (await denyAll.client.callTool({
          name,
          arguments: calls[name],
        })) as ToolResult;
        assert.equal(errorCode(result), 'FORBIDDEN', name);
      }
      assert.deepEqual(
        denied,
        WRITE_TOOLS.map((name) => OPERATIONS[name]),
      );
    } finally {
      await denyAll.close();
    }
  },
);

test(
  'stdio: --owner owns created files and --principal is the event actor',
  T,
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-write-stdio-'));
    const stack = await startLocalStack(dir);
    // Release the SQLite file for the child server.
    await stack.files.close();
    const tenant = 'tenant-stdio-write-4d';
    const mcp = await spawnMcpStdio({
      args: [
        '--tenant',
        tenant,
        '--principal',
        'p1',
        '--owner',
        'o1',
        '--scopes',
        'read,write',
      ],
      env: stackEnv(dir, stack.emulatorUrl),
    });
    let fileId: string | undefined;
    try {
      const created = (await mcp.client.callTool({
        name: 'create_text_file',
        arguments: { text: 'stdio note', name: 'stdio.txt' },
      })) as ToolResult;
      assert.notEqual(created.isError, true, firstText(created));
      const file = created.structuredContent!.file as FileJson;
      fileId = file.id;
      assert.equal(file.ownerId, 'o1');
      const trashed = (await mcp.client.callTool({
        name: 'trash_file',
        arguments: { fileId },
      })) as ToolResult;
      assert.notEqual(trashed.isError, true, firstText(trashed));
      // Over the wire: tenantId is refused, never used.
      const refused = (await mcp.client.callTool({
        name: 'restore_file',
        arguments: { fileId, tenantId: 'other-tenant' },
      })) as ToolResult;
      assert.equal(refused.isError, true);
      assert.ok(firstText(refused).includes(MCP_REMOVED_ARGUMENT_HINT));
    } finally {
      await mcp.close();
    }
    const files = reopenLocalFiles(dir, stack.emulatorUrl);
    try {
      const ctx = { principal: { id: 'reader', tenantId: tenant } };
      assert.ok(fileId, 'create_text_file returned a file');
      const record = await files.get(fileId, ctx, { includeTrashed: true });
      assert.equal(record.ownerId, 'o1');
      assert.ok(
        record.trashedAt,
        'still trashed: the refused restore did nothing',
      );
      const events = (await files.listEvents(ctx, { fileId })).events;
      const trashedEvent = events.find(
        (event) => event.type === 'file.trashed',
      );
      assert.ok(trashedEvent, 'file.trashed recorded');
      assert.equal(trashedEvent.actor, 'p1');
    } finally {
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
