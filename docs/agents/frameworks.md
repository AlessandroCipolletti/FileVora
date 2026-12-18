# Framework helpers

No UI components. Copy-paste examples are in [docs/frameworks.md](../frameworks.md). Map your workspace to `principal.tenantId` as in [host-integration.md](host-integration.md).

- `filevora/next`: `createNextHandlers` for App Router route files, `uploadFormFile` for a server action body. The app file adds `'use server'`.
- `filevora/express`: `expressMiddleware(handler)`.
- `filevora/fastify`: `fastifyPlugin(handler)` calls `reply.hijack()`.
- `filevora/hono`: `honoHandler(handler)`.
- MCP (experimental data tools): the same adapters take the `createFilesMcpHandler` handler from `filevora/mcp`; Next.js uses `createNextMcpHandlers` (`runtime = 'nodejs'`). See [docs/agents/mcp.md](mcp.md).
- `filevora/client`: `upload` (progress events), `waitForProcessing`, `uploadDirect`, `fetchSigned`. This entry does not import Node builtins.
- `filevora/react`: `useUpload`, `useFileProgress`, `useUsage`, `useBulkOperation`, `usePlaceholder`. Optional peer `react`. The hooks return state only.
