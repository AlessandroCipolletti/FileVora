# Capability manifest

`docs/agents/capabilities.json` is the machine-readable description of this package. Schema version 2 keeps the feature status list and adds `catalog`.

`catalog` is generated from source:

- public exports, from `package.json` and each entry file
- HTTP routes, from `HTTP_ROUTES`
- config keys, from the Zod options schema
- env variables, from `envSchema`, with the default used when the variable is unset
- error codes, from `ERROR_CATALOG`, including the cause and the first fix
- the progress event fields, from `PROGRESS_EVENT_FIELDS`

Feature status and the prose notes live in `docs/agents/capabilities.hand.json`. Change those there, then run:

```bash
pnpm manifest
```

`pnpm manifest:check` is part of `pnpm run ci` and of the GitHub Actions build job. It fails when the committed copies differ. The package copy and the docs copy are the same bytes.

```bash
npx filevora manifest --json
```

```ts
import { readManifest } from 'filevora/manifest';
```

`npx filevora mcp` speaks MCP on stdin and stdout. It needs the optional peer `@modelcontextprotocol/server` (`npm i @modelcontextprotocol/server`); without it `filevora mcp` prints an install hint and exits 1. Diagnostic tools (always listed, no identity needed):

- `manifest_lookup` with an optional dotted `section`
- `validate_config` (no arguments): validates the server's own configuration and returns it with secrets redacted
- `doctor` (no arguments): runs `filevora doctor` on the server's own configuration, secrets redacted
- `validate_list_query` with an optional `query` object: checks `GET /files` filters against the server's configuration, without the database
- `descriptions_status` (no arguments): whether Gemini descriptions can run with the server's configuration

Data tools (experimental) act on the tenant the server is started with (`filevora mcp --tenant <id>` or `FILEVORA_MCP_TENANT`): `list_files`, `get_file`, `semantic_search_files`, `get_usage` (optional `ownerId` filter), `list_jobs`, `get_job`, `list_events`, `get_hls_info` (scope `read`, the default; results in `structuredContent` with an `outputSchema`, list pages capped by `FILEVORA_MCP_MAX_RESULTS`, file names, tags, attrs, descriptions, and event payloads returned only as capped data fields), and `retry_job`, `describe_file` (scope `write`). Without a tenant they answer [`MCP_IDENTITY_REQUIRED`](../errors/MCP_IDENTITY_REQUIRED.md). Since 1.6.0 no tool accepts `tenantId`, `ownerId` (except the `get_usage` filter), or `env`; passing one fails input validation.
