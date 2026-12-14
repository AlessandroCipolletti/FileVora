// Feature set: MCP over stdio (experimental data tools). Starts `filevora mcp` the way an MCP
// client config does (`--tenant`, `--scopes`, the configuration in the child's environment),
// connects the official MCP client, and drives the read and write tools and a resource.
// Uses the in-process S3 emulator and SQLite from `createTestFiles`, plus Redis on REDIS_URL.
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createTestFiles } from 'filevora/testing';

const TENANT = 'recipe-tenant';
const here = path.dirname(fileURLToPath(import.meta.url));
// What `npx filevora` runs in an app that installed filevora.
const bin = path.join(here, 'node_modules', 'filevora', 'bin', 'filevora.js');

interface ToolResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

const harness = await createTestFiles();
const { config } = harness.files;

/** The child sees only the Filevora settings chosen here, as in a client config's `env` block. */
function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('FILEVORA_') || key === 'REDIS_URL') continue;
    if (value !== undefined) env[key] = value;
  }
  return {
    ...env,
    FILEVORA_ENV: 'test',
    FILEVORA_DATABASE_URL: config.database.url,
    REDIS_URL: config.queue.redisUrl,
    FILEVORA_S3_ENDPOINT: config.storage.s3.endpoint!,
    FILEVORA_S3_BUCKET: config.storage.s3.bucket,
    FILEVORA_S3_REGION: config.storage.s3.region,
    FILEVORA_S3_ACCESS_KEY_ID: config.storage.s3.accessKeyId!,
    FILEVORA_S3_SECRET_ACCESS_KEY: config.storage.s3.secretAccessKey!,
    FILEVORA_S3_FORCE_PATH_STYLE: 'true',
    FILEVORA_SIGNING_SECRET: config.signingSecrets[0]!,
    FILEVORA_PROCESSING_MODE: 'sync',
    FILEVORA_WORKER_AUTOSPAWN: 'false',
  };
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const result = (await client.callTool({
    name,
    arguments: args,
  })) as ToolResult;
  assert.notEqual(
    result.isError,
    true,
    `${name}: ${result.content[0]?.text ?? ''}`,
  );
  assert.ok(result.structuredContent, `${name} returns structuredContent`);
  return result.structuredContent;
}

let client: Client | undefined;
// The server logs to stderr (stdout carries only MCP messages). Keep it, and show it only on failure.
let serverStderr = '';
try {
  // A file the host app already stored for this tenant.
  const seeded = await harness.files.createTextFile(
    { text: 'Quarterly notes', name: 'notes.txt' },
    { principal: { id: 'host-user', tenantId: TENANT } },
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, 'mcp', '--tenant', TENANT, '--scopes', 'read,write'],
    env: childEnv(),
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (chunk: Buffer) => {
    serverStderr += chunk.toString('utf8');
  });
  client = new Client({ name: 'mcp-stdio-recipe', version: '1.0.0' });
  await client.connect(transport);

  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  assert.ok(names.includes('list_files') && names.includes('trash_file'));
  // The delivery scope was not granted, so its tools are not listed.
  assert.ok(!names.includes('get_delivery_url'));

  const listed = await call(client, 'list_files');
  const items = listed.items as Array<{ id: string; name: string }>;
  assert.ok(items.some((item) => item.id === seeded.id));

  const created = await call(client, 'create_text_file', {
    text: 'Written by an agent',
    name: 'agent.txt',
  });
  const fileId = (created.file as { id: string }).id;

  const detail = await call(client, 'get_file', { fileId });
  assert.equal((detail.file as { name: string }).name, 'agent.txt');

  const resource = await client.readResource({
    uri: `filevora://files/${fileId}/text`,
  });
  assert.equal(
    (resource.contents[0] as { text?: string }).text,
    'Written by an agent',
  );

  await call(client, 'trash_file', { fileId });
  await call(client, 'restore_file', { fileId });

  // The tenant is the server's: a tenantId argument is refused, never used.
  const refused = (await client.callTool({
    name: 'list_files',
    arguments: { tenantId: 'another-tenant' },
  })) as ToolResult;
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]?.text ?? '', /tenantId is not accepted/);

  process.stdout.write(
    `${JSON.stringify({ ok: true, recipe: 'mcp-stdio' })}\n`,
  );
} catch (error) {
  if (serverStderr)
    process.stderr.write(`filevora mcp stderr:\n${serverStderr}`);
  throw error;
} finally {
  await client?.close().catch(() => undefined);
  await harness.close();
}
