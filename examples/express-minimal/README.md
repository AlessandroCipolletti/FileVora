# express-minimal

Express 5 app that mounts Filevora with `expressMiddleware` from `filevora/express`. The Filevora routes live under `/api/files`.

## Recipe check (no services)

```bash
pnpm --filter express-minimal exec node --experimental-strip-types server.ts --check
# or from the repo root
node --experimental-strip-types examples/express-minimal/server.ts --check
```

`--check` starts Express on an ephemeral port, uploads a PNG through `/api/files`, waits for processing, fetches the original, lists the MCP tools at `POST /mcp` with the official MCP client, and prints `{"ok":true,"recipe":"express-minimal"}`.

## MCP endpoint (experimental)

`POST /mcp` mounts `createFilesMcpHandler` from `filevora/mcp` with the same `authenticate`, `authorize`, and `policy` callbacks as the files handler (read scope). It needs the optional peer `@modelcontextprotocol/server`. Mount it before any body parser on that path.

## Run the server

Set the same variables as `examples/node-minimal` (database, `REDIS_URL`, `FILEVORA_S3_*`), then:

```bash
node --experimental-strip-types examples/express-minimal/server.ts
```

Mount the middleware on a regular expression, not `app.use('/api/files', ...)`. `app.use` strips the prefix from `req.url`, and the handler routes on the full path.
