# Capability manifest

`docs/agents/capabilities.json` is the machine-readable description of this package. Schema version 2 keeps the feature status list and adds `catalog`.

`catalog` is generated from source:

- public exports, from `package.json` and each entry file
- HTTP routes, from `HTTP_ROUTES`
- config keys, from the Zod options schema
- env variables, from `envSchema`, with the default used when the variable is unset
- error codes, from `ERROR_CATALOG`, including the cause and the first fix
- the progress event fields, from `PROGRESS_EVENT_FIELDS`
- the MCP tools, resources, and scopes (`catalog.mcp`), from `packages/filevora/src/mcp/catalog.ts`

Feature status and the prose notes live in `docs/agents/capabilities.hand.json`. Change those there, then run:

```bash
pnpm manifest
```

`pnpm manifest:check` is part of `pnpm run ci` and of the GitHub Actions build job. It fails when the committed copies differ. The package copy and the docs copy are the same bytes.

`productionUsage` lists projects that use Filevora in production. Each entry has its own `features` list. `productionVerified` is the separate map of features with production evidence; it stays `{}` until features are confirmed and added to `capabilities.hand.json`. An entry in `productionUsage` with `features: []` does not make any feature production-verified (`docs.test.ts` and the README wording check this).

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

Over HTTP (`createFilesMcpHandler`) only `manifest_lookup` is served among them. The MCP data tools, resources, scopes, limits, and the HTTP handler are **experimental** (`mcpDataTools`) and documented in [docs/agents/mcp.md](mcp.md) (agent short form) and [docs/mcp.md](../mcp.md) (full guide, generated tool catalog). They act on the tenant the server is started with (`filevora mcp --tenant <id>` or `FILEVORA_MCP_TENANT`) or that the host's `authenticate` returns; without a tenant they answer [`MCP_IDENTITY_REQUIRED`](../errors/MCP_IDENTITY_REQUIRED.md). Since 1.6.0 no tool accepts `tenantId`, `ownerId` (except the `get_usage` filter), or `env`; passing one fails input validation.

The manifest carries the whole MCP catalog in `catalog.mcp` (tools with scopes, annotations, input and output schemas; resources; scopes; limits; never-exposed operations). Read it with `manifest_lookup { "section": "catalog.mcp.tools" }`.
