import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MCP_TOOL_SPECS } from '../dist/mcp/catalog.js';
import { allowAll, callMcpTool } from '../dist/mcp/registry.js';
import type { McpRuntime } from '../dist/mcp/types.js';
import type { Files } from '../dist/server/index.js';
import { assertUsageReportShape, PNG, uploadPng } from './usage-helpers.ts';
import { startLocalStack } from './local-stack.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const other = { id: 'user-b', tenantId: 'tenant-a' };

async function openService(dedup: { mode: 'off' | 'share' }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-dedup-usage-'));
  const stack = await startLocalStack(dir, {
    dedup: { mode: dedup.mode },
    processing: { mode: 'sync', spawn: 'never' },
    usage: { cacheTtlSeconds: 0 },
  });
  return { dir, stack, files: stack.files };
}

async function closeService(opened: {
  dir: string;
  stack: { files: Files; closeEmulator: () => Promise<void> };
}) {
  await opened.stack.files.close();
  await opened.stack.closeEmulator();
  rmSync(opened.dir, { recursive: true, force: true });
}

test('share: quota counts both files; physical counts content once', async () => {
  const opened = await openService({ mode: 'share' });
  try {
    await uploadPng(opened.files, principal, { filename: 'a.png' });
    await uploadPng(opened.files, principal, { filename: 'b.png' });
    const usage = await opened.files.getUsage({ principal }, { fresh: true });
    assertUsageReportShape(usage);
    const bytes = PNG.byteLength;
    assert.equal(usage.quota.usedBytes, bytes * 2);
    assert.equal(usage.storage.originalBytes, bytes * 2);
    assert.equal(usage.storage.physicalOriginalBytes, bytes);
    assert.equal(usage.storage.dedupSavedBytes, bytes);
  } finally {
    await closeService(opened);
  }
});

test('dedup off: physical equals logical; saved is zero', async () => {
  const opened = await openService({ mode: 'off' });
  try {
    await uploadPng(opened.files, principal, { filename: 'a.png' });
    await uploadPng(opened.files, principal, { filename: 'b.png' });
    const usage = await opened.files.getUsage({ principal }, { fresh: true });
    const bytes = PNG.byteLength;
    assert.equal(usage.storage.originalBytes, bytes * 2);
    assert.equal(usage.storage.physicalOriginalBytes, bytes * 2);
    assert.equal(usage.storage.dedupSavedBytes, 0);
  } finally {
    await closeService(opened);
  }
});

test('trashed shared file still counts logically and holds physical content', async () => {
  const opened = await openService({ mode: 'share' });
  try {
    const first = await uploadPng(opened.files, principal, {
      filename: 'a.png',
    });
    await uploadPng(opened.files, principal, { filename: 'b.png' });
    await opened.files.trash(first.id, { principal });
    const usage = await opened.files.getUsage({ principal }, { fresh: true });
    const bytes = PNG.byteLength;
    assert.equal(usage.quota.usedBytes, bytes * 2);
    assert.equal(usage.storage.physicalOriginalBytes, bytes);
    assert.equal(usage.storage.dedupSavedBytes, bytes);
    assert.equal(usage.trash.files, 1);
    assert.equal(usage.trash.bytes, bytes);
  } finally {
    await closeService(opened);
  }
});

test('MCP find_duplicates lists readable dupes only', async () => {
  const opened = await openService({ mode: 'off' });
  try {
    const names = new Set(MCP_TOOL_SPECS.map((spec) => spec.name));
    assert.ok(names.has('find_duplicates'));
    assert.ok(
      ![...names].some((name) => /instant/i.test(name)),
      'no instant-upload MCP tool',
    );

    const first = await uploadPng(opened.files, principal, {
      filename: 'a.png',
    });
    await uploadPng(opened.files, principal, { filename: 'b.png' });
    await uploadPng(opened.files, other, { filename: 'c.png' });

    const runtime: McpRuntime = {
      transport: 'stdio',
      config: opened.files.config,
      options: {},
      env: {},
      identity: { principal, source: 'stdio-config' },
      scopes: ['read'],
      authorize: allowAll,
      stderr: () => undefined,
      files: opened.files,
    };
    const result = await callMcpTool(
      'find_duplicates',
      { fileId: first.id },
      { runtime, signal: new AbortController().signal },
    );
    assert.notEqual(result.isError, true);
    const items = result.structuredContent?.items as Array<{ id: string }>;
    assert.equal(items.length, 1);
    assert.equal(items[0]?.id !== first.id, true);
  } finally {
    await closeService(opened);
  }
});
