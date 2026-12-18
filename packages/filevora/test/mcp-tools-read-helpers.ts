import assert from 'node:assert/strict';
import { MCP_TOOL_SPECS, type McpToolSpec } from '../dist/mcp/catalog.js';
import { allowAll } from '../dist/mcp/registry.js';
import type { McpRuntime } from '../dist/mcp/types.js';
import type { Files } from '../dist/server/index.js';
import { firstText, schemaIssues } from './mcp-helpers.ts';

/**
 * 1.6.0 step 03a: the `data` read tools (scope `read`) with
 * `outputSchema`, `structuredContent` projections, a fixed text summary,
 * pagination capped by `mcp.maxResults`, `authorize` with the HTTP operation,
 * and tenant isolation. Needs `REDIS_URL` (in-process `startLocalStack`).
 */

const T = { timeout: 120_000 };
// Tenant names that cannot appear by accident in any fixed message.
const TENANT_ONE = 'tenant-one-7c';
const TENANT_TWO = 'tenant-two-7c';
const PRINCIPAL = { id: 'mcp', tenantId: TENANT_ONE };

const READ_TOOLS = [
  'list_files',
  'get_file',
  'find_duplicates',
  'semantic_search_files',
  'get_usage',
  'list_jobs',
  'get_job',
  'list_events',
  'get_hls_info',
];

/** Valid arguments for every read tool (they pass input validation). */
const READ_CALLS: Record<string, Record<string, unknown>> = {
  list_files: {},
  get_file: { fileId: 'file_missing' },
  find_duplicates: { fileId: 'file_missing' },
  semantic_search_files: { query: 'dogs' },
  get_usage: {},
  list_jobs: {},
  get_job: { jobId: 'job_missing' },
  list_events: {},
  get_hls_info: { fileId: 'file_missing' },
};

const spec = (name: string): McpToolSpec =>
  MCP_TOOL_SPECS.find((item) => item.name === name)!;

type ToolResult = {
  content: unknown;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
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
    scopes: ['read'],
    authorize: allowAll,
    stderr: () => undefined,
    files,
    ...overrides,
  };
}

async function assertMatchesOutputSchema(
  name: string,
  result: ToolResult,
): Promise<void> {
  assert.notEqual(result.isError, true, `${name}: ${firstText(result)}`);
  assert.ok(result.structuredContent, `${name}: structuredContent`);
  const issues = await schemaIssues(
    spec(name).outputSchema!,
    result.structuredContent,
  );
  assert.deepEqual(issues, [], `${name}: ${issues.join('; ')}`);
  // The text is the fixed summary, never JSON of the result.
  assert.ok(!firstText(result).startsWith('{'), name);
}

export {
  PRINCIPAL,
  READ_CALLS,
  READ_TOOLS,
  T,
  TENANT_ONE,
  TENANT_TWO,
  assertMatchesOutputSchema,
  runtimeFor,
  spec,
};
export type { ToolResult };
