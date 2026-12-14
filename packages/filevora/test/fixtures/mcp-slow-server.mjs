// stdio MCP server for test/mcp-transport.test.ts: the real `buildMcpServer`
// plus one internal test tool, `slow`, that reports progress every 50 ms until
// the client cancels the call, then writes `aborted` to stderr.
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadMcpSdk } from '../../dist/mcp/sdk.js';
import { buildMcpServer } from '../../dist/mcp/server.js';

const sdk = loadMcpSdk();
if (!sdk) {
  process.stderr.write('MCP SDK missing\n');
  process.exit(1);
}

const runtime = {
  transport: 'stdio',
  config: null,
  options: {},
  env: process.env,
  identity: null,
  scopes: [],
  authorize: () => true,
  stderr: (line) => process.stderr.write(line),
};

const slow = {
  spec: {
    name: 'slow',
    title: 'Slow test tool',
    description: 'Reports progress until the call is cancelled.',
    mode: 'diag',
    scope: null,
    operation: null,
    experimental: false,
    transports: ['stdio'],
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: { type: 'object', properties: {} },
  },
  handler: async (_args, ctx) => {
    let step = 0;
    while (!ctx.signal.aborted) {
      step += 1;
      await ctx.progress?.({ progress: step, message: 'working' });
      // Repeated (not increasing) progress must be dropped by the notifier.
      await ctx.progress?.({ progress: step });
      await sleep(50);
    }
    process.stderr.write('aborted\n');
    return { content: [{ type: 'text', text: 'aborted' }] };
  },
};

sdk.stdio.serveStdio(
  () => buildMcpServer(sdk, runtime, { extraTools: [slow] }),
  { legacy: 'serve' },
);
