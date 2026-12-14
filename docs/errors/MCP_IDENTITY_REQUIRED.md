# MCP_IDENTITY_REQUIRED

This MCP tool needs a tenant configured on the server; tools never accept tenantId, ownerId, or env arguments.

Category: `auth`. HTTP 401. Retryable: false.

A `filevora mcp` data tool (`list_files`, `semantic_search_files`, `get_usage`, `list_jobs`, `get_job`, `list_events`, `retry_job`, `describe_file`, `get_hls_info`, and the tools added later) was called on a stdio server started without a tenant. The call opens no database, storage, or queue connection. Diagnostic tools (`manifest_lookup`, `validate_config`, `doctor`, `validate_list_query`, `descriptions_status`) keep working without a tenant. Over HTTP this code cannot occur: a request without an authenticated principal is answered 401 before any tool runs.

On a server without a tenant, `tools/list` still lists the data tools of the granted scopes, with the description prefix `Requires a server-configured tenant.`, so an agent gets this documented error instead of an unknown-tool error.

## Tools never take identity or config arguments

Since Filevora 1.6.0 the tenant, principal, owner, and configuration come only from the server:

- stdio: `--tenant`, `--principal`, `--owner` (or `FILEVORA_MCP_TENANT`, `FILEVORA_MCP_PRINCIPAL`, `FILEVORA_MCP_OWNER`), fixed for the process; flags win over the environment.
- HTTP: the host `authenticate` callback (and `policy` for the owner).

A call that still passes `tenantId`, `env`, or `ownerId` (except the `get_usage` owner filter) fails input validation before any handler runs:

```text
Input validation error: Invalid arguments for tool list_jobs: tenantId is not accepted. tenantId, ownerId and env are not tool arguments since Filevora 1.6.0; configure the server (see docs/errors/MCP_IDENTITY_REQUIRED.md).
```

The names are refused at any depth (also inside an object argument such as the `query` of `validate_list_query`). The error names the argument, never its value. There is no deprecation period and no development-mode fallback.

## Before and after

Before (1.5.0), the model chose the tenant on every call:

```bash
filevora mcp
# tools/call list_jobs { "tenantId": "acme", "env": { ... } }
```

After (1.6.0), the operator chooses it once:

```bash
filevora mcp --tenant acme --principal ops-bot --owner ops-bot
# tools/call list_jobs { }
```

In a client configuration such as `.mcp.json`:

```json
{
  "mcpServers": {
    "filevora": {
      "command": "npx",
      "args": ["filevora", "mcp"],
      "env": {
        "FILEVORA_MCP_TENANT": "acme",
        "FILEVORA_MCP_PRINCIPAL": "ops-bot",
        "FILEVORA_MCP_OWNER": "ops-bot"
      }
    }
  }
}
```

`--principal` is the actor recorded in events and passed to `authorize` (default `mcp`); `--owner` is the owner of files created through MCP, the quota owner, and the default `get_usage` owner. Both are optional; `--tenant` alone is enough. The rest of the configuration (`FILEVORA_DATABASE_URL`, `REDIS_URL`, S3, `FILEVORA_GEMINI_API_KEY`, ...) is the server process environment as for every Filevora command.

## Resolutions

- configure_tenant: Start `filevora mcp --tenant <tenantId> [--principal <id>] [--owner <ownerId>]`, or set `FILEVORA_MCP_TENANT` (optionally `FILEVORA_MCP_PRINCIPAL`, `FILEVORA_MCP_OWNER`) in the server environment.
- use_http_auth: Over HTTP, return the tenant from the host `authenticate` callback.
