import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MCP_TOOL_SPECS, toolSpecs } from '../dist/mcp/catalog.js';
import { MCP_BULK_UPDATE_MAX_FILES } from '../dist/mcp/tools/bulk.js';
import { allowAll } from '../dist/mcp/registry.js';
import type { McpRuntime } from '../dist/mcp/types.js';
import { startLocalStack } from './local-stack.ts';
import { connectInProcess, firstText, stackEnv } from './mcp-helpers.ts';
import { uploadPng } from './usage-helpers.ts';

const TENANT = 'tenant-mcp-bulk';
const PRINCIPAL = { id: 'mcp-bulk', tenantId: TENANT };

test('bulk MCP tools are in write/delivery scopes and bulk_update_files caps ids', async () => {
  const bulk = MCP_TOOL_SPECS.find((item) => item.name === 'bulk_update_files');
  const archive = MCP_TOOL_SPECS.find(
    (item) => item.name === 'create_archive_url',
  );
  assert.ok(bulk);
  assert.ok(archive);
  assert.equal(bulk.scope, 'write');
  assert.equal(archive.scope, 'delivery');
  assert.equal(MCP_BULK_UPDATE_MAX_FILES, 100);
  const writeTools = toolSpecs({ scopes: ['write'], transport: 'stdio' }).map(
    (item) => item.name,
  );
  assert.ok(writeTools.includes('bulk_update_files'));
  const deliveryTools = toolSpecs({
    scopes: ['delivery'],
    transport: 'stdio',
  }).map((item) => item.name);
  assert.ok(deliveryTools.includes('create_archive_url'));
});

test('bulk_update_files tags two files over in-process MCP', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-bulk-run-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const a = await uploadPng(stack.files, PRINCIPAL, { filename: 'a.png' });
    const b = await uploadPng(stack.files, PRINCIPAL, { filename: 'b.png' });
    const runtime: McpRuntime = {
      transport: 'stdio',
      config: stack.files.config,
      options: {},
      env: stackEnv(dir, stack.emulatorUrl),
      identity: { principal: PRINCIPAL, source: 'stdio-config' },
      scopes: ['write'],
      authorize: allowAll,
      stderr: () => undefined,
      files: stack.files,
    };
    const mcp = await connectInProcess(runtime);
    const tagged = (await mcp.client.callTool({
      name: 'bulk_update_files',
      arguments: {
        fileIds: [a.id, b.id],
        tags: [{ tag: 'mcp-bulk', category: 'custom' }],
      },
    })) as { isError?: boolean; structuredContent?: Record<string, unknown> };
    await mcp.close();
    assert.notEqual(tagged.isError, true);
    const structured = tagged.structuredContent as { succeeded?: number };
    assert.equal(structured.succeeded, 2);
    assert.match(
      firstText(tagged as { content: unknown }),
      /Bulk update finished/,
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
