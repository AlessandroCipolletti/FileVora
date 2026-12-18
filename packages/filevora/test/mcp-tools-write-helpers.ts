import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { allowAll } from '../dist/mcp/registry.js';
import type { McpRuntime } from '../dist/mcp/types.js';
import type { Files } from '../dist/server/index.js';
import { sampleMp4 } from '../dist/testing/index.js';

/**
 * 1.6.0 step 04a: the eight `data` write tools (scope `write`): catalog,
 * listing by scope, happy paths against `outputSchema`, one error path each,
 * HTTP parity of `authorize` operations, error codes and events, tenant
 * isolation, the identity rule, never-exposed destructive tools, and the
 * `--owner` / `--principal` identity over stdio. Needs `REDIS_URL`.
 */

const T = { timeout: 150_000 };
// Names that cannot appear by accident in any fixed message.
const TENANT_ONE = 'tenant-write-one-4d';
const PRINCIPAL = { id: 'mcp-writer', tenantId: TENANT_ONE };

const WRITE_TOOLS = [
  'describe_file',
  'retry_job',
  'create_text_file',
  'set_tags',
  'set_attrs',
  'set_visibility',
  'trash_file',
  'restore_file',
] as const;
type WriteTool = (typeof WRITE_TOOLS)[number];

/** Valid arguments for every write tool on file `fileId` / job `jobId`. */
function writeCalls(
  fileId: string,
  jobId: string,
): Record<WriteTool, Record<string, unknown>> {
  return {
    describe_file: { fileId },
    retry_job: { jobId },
    create_text_file: { text: 'created by a write call' },
    set_tags: { fileId, tags: [{ tag: 'denied' }], mode: 'replace' },
    set_attrs: { fileId, attrs: { denied: 'yes' }, mode: 'replace' },
    set_visibility: { fileId, visibility: 'public' },
    trash_file: { fileId },
    restore_file: { fileId },
  };
}

/** The HTTP operation of each tool (route table). */
const OPERATIONS: Record<WriteTool, string> = {
  create_text_file: 'file.import',
  set_tags: 'file.visibility',
  set_attrs: 'file.visibility',
  set_visibility: 'file.visibility',
  trash_file: 'file.trash',
  restore_file: 'file.restore',
  retry_job: 'jobs.retry',
  describe_file: 'process.request',
};

type ToolResult = {
  content: unknown;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type FileJson = {
  id: string;
  name: string;
  visibility: string;
  isText: boolean;
  textBytes: number | null;
  ownerId: string;
  tags: Array<{ tag: string; category: string }>;
  attrs: Record<string, string>;
  trashedAt: string | null;
  purgeAfter: string | null;
  description: { status: string | null; long: string | null } | null;
};

function runtimeFor(
  files: Files,
  overrides: Partial<McpRuntime> = {},
): McpRuntime {
  return {
    transport: 'stdio',
    config: files.config,
    options: {},
    env: {},
    identity: { principal: PRINCIPAL, source: 'stdio-config' },
    scopes: ['read', 'write'],
    authorize: allowAll,
    stderr: () => undefined,
    files,
    ...overrides,
  };
}

/** A `files` stand-in whose every method fails the test when called. */
function untouchableFiles(): Files {
  return new Proxy(
    {},
    {
      get(_target, key) {
        if (key === 'then') return undefined;
        return () => {
          throw new Error(`service method ${String(key)} was called`);
        };
      },
    },
  ) as Files;
}

function errorCode(result: ToolResult): string | undefined {
  return (result.structuredContent as { error?: { code: string } } | undefined)
    ?.error?.code;
}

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

/** The id of the failed job of `fileId`. */
async function failedJobId(
  files: Files,
  principal: { id: string; tenantId: string },
  fileId: string,
): Promise<string> {
  const page = await files.listJobs({ principal }, { fileId, state: 'failed' });
  assert.ok(page.items.length >= 1, 'a failed job exists');
  return page.items[0]!.id;
}

export {
  OPERATIONS,
  PRINCIPAL,
  T,
  WRITE_TOOLS,
  errorCode,
  failedJobId,
  failingFfmpeg,
  runtimeFor,
  untouchableFiles,
  uploadMp4,
  writeCalls,
};
export type { FileJson, ToolResult, WriteTool };
