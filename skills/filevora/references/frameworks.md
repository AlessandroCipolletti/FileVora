# Framework wiring

Filevora ships headless HTTP adapters and optional React hooks. It does not ship UI components.

## Server adapters

Create one `files = createFiles(...)` instance and one `handler = createFilesHandler({ files, basePath: '/api/files', health: true, authenticate, authorize, policy })`:

- **Express** (`filevora/express`): `app.use('/api/files', expressMiddleware(handler))`
- **Fastify** (`filevora/fastify`): `await fastify.register(fastifyPlugin(handler), { prefix: '/api/files' })` (plain `register`, not wrapped in `fastify-plugin`)
- **Hono** (`filevora/hono`): `hono.all('/*', honoHandler(handler))`
- **Next.js App Router** (`filevora/next`): export `{ GET, HEAD, POST, PUT, PATCH, DELETE } = createNextHandlers({ files, basePath: '/api/files', health: true, authenticate, authorize, policy })` from `app/api/files/[[...path]]/route.ts`. Server Actions can use `uploadFormFile`.
- **NestJS**: mount `createFilesHandler` inside a controller using `handleNodeRequest(handler, req, res)` from `filevora/http` (no separate `@filevora/nest` package is needed).

MCP over HTTP (experimental data tools): `createFilesMcpHandler({ files, authenticate, authorize, policy })` from `filevora/mcp`, mounted with the same adapters (`app.all('/mcp', expressMiddleware(mcp))` before any body parser, `fastify.register(fastifyPlugin(mcp), { prefix: '/mcp' })`, `hono.all('/mcp', honoHandler(mcp))`) or `createNextMcpHandlers` from `filevora/next`. See [docs/agents/mcp.md](../../../docs/agents/mcp.md).

## Browser client and React hooks

- `filevora/client` has no Node built-ins and no React dependency. Use `createUploadClient({ endpoint: '/api/files' })`.
- `filevora/react` exports `useUpload` and `useFileProgress` hooks only. The host application renders all UI elements.

## Worker

In every framework, run the BullMQ worker in a separate long-running process: `REDIS_URL=redis://127.0.0.1:6379 npx filevora worker`.
