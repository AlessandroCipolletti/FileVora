# MCP over stdio (experimental data tools)

```bash
pnpm services:up
REDIS_URL=redis://127.0.0.1:16379 node --experimental-strip-types examples/mcp-stdio/run.ts
```

`run.ts` starts `filevora mcp --tenant recipe-tenant --scopes read,write` as a child process, the way an MCP client configuration does, with the Filevora settings in the child's environment. It connects the official MCP client (`@modelcontextprotocol/client`) over stdio, then:

- checks that `list_files` and `trash_file` are listed and `get_delivery_url` is not (the `delivery` scope was not granted);
- finds a file the host stored for the tenant with `list_files`;
- creates a text file with `create_text_file`, reads it with `get_file` and the `filevora://files/{fileId}/text` resource;
- trashes and restores it with `trash_file` and `restore_file`;
- checks that a `tenantId` argument is refused;

and prints `{"ok":true,"recipe":"mcp-stdio"}`.

Storage is the in-process S3 emulator and SQLite from `createTestFiles` (`filevora/testing`); the queue needs Redis on `REDIS_URL`. The MCP data tools are experimental (excluded from the 1.x semver stability promise). The server needs the optional peer `@modelcontextprotocol/server`. Client configurations for Claude Code, Claude Desktop, and Cursor: [docs/mcp.md](../../docs/mcp.md#configure-an-mcp-client-stdio).
