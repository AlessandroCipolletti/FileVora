# Feature: A complete, authenticated MCP server (target release: Filevora 1.6.0)

You are working in the Filevora repository (`https://github.com/AlessandroCipolletti/Filevora`). Filevora is a stable 1.x library: a headless TypeScript SDK for the file lifecycle (resumable upload, S3 storage, BullMQ processing, signed delivery, descriptions, semantic search). It is in production inside Boostrad.

This feature ships in **Filevora 1.6.0**, a minor release. It builds on:

- **1.1.0**: trash and restore
- **1.2.0**: usage and quotas
- **1.3.0**: jobs and the event log
- **1.4.0**: HLS, experimental
- **1.5.0**: OpenTelemetry, experimental

If any of these is missing from the branch you start from, stop and tell the maintainer.

Everything must be additive and backward compatible under `docs/stability.md`. The exceptions are the transport bug fix and the security hardening described below, which are documented as such.

## Goal

Turn `filevora mcp` from a mostly diagnostic helper into a **real MCP server** that an AI agent can use to work with a tenant's files safely. It must be able to:

- list, search, and inspect files;
- import a file from a URL and create text files;
- mint short-lived delivery links;
- manage tags, attributes, trash and restore, and jobs;
- read usage and events.

All of this must happen **with explicit authentication and authorization**, so that the identity and tenant come from the server configuration or the host's auth, **never from what the model writes in a tool argument**.

The server runs in two ways:
- **stdio**, for local, single-operator use (Claude Desktop, Claude Code, Cursor);
- **Streamable HTTP**, mounted inside the host app behind the host's own authentication, for remote and multi-user use.

## Read first

- `packages/filevora/src/mcp/stdio.ts` (the whole file, about 300 lines), `cli/main.ts` (the `mcp` command), `docs/agents/manifest.md` (the current MCP docs), and the existing MCP tests.
- `docs/stability.md`, `adr/0030-experimental-features.md`, `adr/0032-stability-policy.md`, and the 1.1.0–1.5.0 ADRs.
- `packages/filevora/src/http/index.ts`: `createFilesHandler`, `authenticate`, `authorize` (operation names), `policy`, and how `ctx` is built.
- `packages/filevora/src/server/service.ts`: every SDK method the new tools will call.
- The current MCP specification. Check the latest **stable** revision at implementation time: the base protocol, the stdio and Streamable HTTP transports, tools (`outputSchema`, `structuredContent`, annotations), resources and resource templates, pagination, cancellation, progress, and the authorization spec for HTTP. Do not rely on memory for spec details. Read the spec.

## Current state (verify each point; they shape the design)

1. **The stdio transport does not follow the MCP spec.**
   - `serveMcp()` reads **all of stdin until EOF** before answering anything. A real MCP client keeps stdin open for the whole session, so the server would never reply.
   - It uses **`Content-Length` framing** (LSP style). MCP stdio uses **newline-delimited JSON-RPC** messages.

   Confirm this with a real client (the official TypeScript SDK client in a test, or MCP Inspector). If confirmed, it is a bug fix for 1.6.0.
2. **`initialize` reports `protocolVersion: '2024-11-05'`** and a hard-coded `serverInfo.version: '0.1.0'`. Version negotiation is missing.
3. **Tool results are plain text only**: no `structuredContent`, no `outputSchema`, no annotations, no pagination.
4. **Tenant from the model.** `semantic_search_files` takes **`tenantId` as a tool argument** and runs with `principal: { id: 'mcp', tenantId }`. Whoever drives the model can read any tenant's files. This is the main security problem.
5. **Config from the model.** Tools accept an **`env` argument**. `semantic_search_files` merges it over `process.env` to build the live service config, so a tool call can redirect the database, S3, or Gemini settings. `validate_config` returns `resolveConfig(...)` output, which may include secrets passed in. Check whether it is redacted.
6. **`list_files` does not list files.** It validates a `GET /files` query and returns it, and `describe_file` only reports whether descriptions are configured.

## Design decisions (record them in an ADR; deviate only with a written reason)

### 1. Spec-compliant transports

- **stdio:**
  - newline-delimited JSON-RPC 2.0, processed **as messages arrive** (streaming), with concurrent requests;
  - support `ping`, `notifications/cancelled` (abort in-flight work where possible), and progress notifications for long tools (URL import, reprocess);
  - all diagnostic output goes to **stderr**; stdout carries only protocol messages.
- **Streamable HTTP:** a new handler the host mounts, for example at `/mcp`, through its framework adapter. Include:
  - session handling as the spec requires;
  - `Origin` validation and DNS-rebinding protection;
  - request size limits;
  - correct status codes.
- **Protocol version:** negotiate it. Support the latest stable revision, and the previous ones if feasible. `serverInfo.version` comes from the package version.
- **Implementation choice.** Decide in the ADR between:
  - (a) the official `@modelcontextprotocol/sdk`, as an **optional peer dependency** loaded lazily only by `filevora mcp` and the MCP handler;
  - (b) keeping the zero-dependency implementation and proving conformance with tests run against the official client.

  Recommendation: **(a)**. Spec details (Streamable HTTP, sessions, auth, pagination, cancellation) are easy to get subtly wrong, and agents trust servers built on the official SDK. If you choose (a), the package must still import cleanly without it, and `filevora mcp` must print a clear install hint when it is missing. Update the docs that currently say the MCP server "does not add a dependency".

### 2. Identity, tenant, and permissions come from outside the model

- **HTTP transport.** Every MCP request goes through the host's **existing `authenticate` callback** (the same one used by `createFilesHandler`), producing the principal. Every tool call goes through the host's **existing `authorize` callback**, with the **same operation names as the HTTP routes** (`file.list`, `file.import`, `file.delivery`, `file.trash`, `jobs.retry`, …), and through `policy` for upload limits and quotas.
  - Filevora is **not** an OAuth authorization server. The host's `authenticate` validates whatever bearer the host uses.
  - Provide an option to return `401` with a `WWW-Authenticate` header pointing to the host's protected-resource metadata URL, and optionally to serve `/.well-known/oauth-protected-resource` from host-provided values, so MCP clients can discover the host's auth as the spec describes.
  - Document how to put the MCP endpoint behind the host's existing login or OAuth.
- **stdio transport.** stdio is a single local operator, so the identity is **configured when the server starts**, never per call:
  - `filevora mcp --tenant <id> --principal <id>`, or `FILEVORA_MCP_TENANT` / `FILEVORA_MCP_PRINCIPAL`;
  - scopes: `--scopes read,write,delivery` / `FILEVORA_MCP_SCOPES`, default **`read`**;
  - optionally `--authorize <module>`, a module exporting an `authorize(operation, ctx)` function, for hosts that want the same rules as their HTTP handler.
  - Without a configured tenant, only the diagnostic tools (manifest, config validation, doctor) are available.
- **Scopes group the tools.** A scope controls which tools are **listed** and callable; `authorize` still decides each call.
  - `read`: list, get, search, usage, jobs read, events read, resources
  - `write`: import from URL, create text file, tags and attrs, visibility, trash and restore, retry and reprocess
  - `delivery`: mint delivery links. Kept separate because a link is a bearer credential that grants access to the file, and that access can leave the conversation.
  - **Never exposed over MCP**, in any scope: permanent delete and purge, empty trash, bulk retry, retention cleanup, events replay, config changes. Say so in the tool docs and the skill.
- **Deprecate the legacy arguments (security hardening):**
  - **`tenantId` on `semantic_search_files`.** When the server has a configured or authenticated tenant, a `tenantId` argument that differs from it is **rejected**, and an equal one is ignored. When no tenant is configured (legacy stdio use), the old behavior keeps working for 1.x, with a stderr deprecation warning and a `doctor` warning, and it is **refused when `FILEVORA_ENV=production`**. It is removed in 2.0.
  - **`env`.** It may only be used by `validate_config` and `doctor`, to check a hypothetical config. It is **never** merged into the live service config of a data tool. `validate_config` output is always redacted.

  Record both in the ADR and the CHANGELOG under **Security**.

### 3. The tool set

Each tool mirrors an SDK method, uses the same validation and error codes, and has:
- an `inputSchema` and an **`outputSchema`**, returning **`structuredContent`** plus a short text summary;
- **annotations**: `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` (true for URL import);
- a precise description written for a model: what it does, what it needs, what it never does;
- **pagination** (`cursor`, `limit`, capped) wherever results can be large.

Proposed tools (refine the names consistently; snake_case, matching the existing ones):

| Tool | Scope | SDK |
| --- | --- | --- |
| `list_files` | read | `list` (filters as in `GET /files`, plus `trashed`) |
| `get_file` | read | `get` (metadata, versions without URLs, description status) |
| `semantic_search_files` | read | `semanticSearch` (experimental, as today; tenant from the server) |
| `get_usage` | read | `getUsage` (1.2.0) |
| `list_jobs`, `get_job` | read | 1.3.0 |
| `list_events` | read | `listEvents` (1.3.0; no long-poll over stdio unless cancellable) |
| `get_delivery_url` | delivery | `signUrl` / `getDeliveryUrls` for **one** version; TTL capped by `FILEVORA_MCP_MAX_URL_TTL_SECONDS` (default 900) |
| `get_hls_url` | delivery | 1.4.0, experimental, same cap |
| `import_from_url` | write | `createFromUrl`, with the same SSRF rules; returns the file id and job; progress notifications until queued |
| `create_text_file` | write | `createTextFile`, size-capped |
| `set_tags`, `set_attrs`, `set_visibility` | write | existing methods; `public` still needs `FILEVORA_ALLOW_PUBLIC_FILES` |
| `trash_file`, `restore_file` | write | 1.1.0 |
| `retry_job`, `reprocess_file` | write | 1.3.0 |
| `describe_file` | write | **real** description trigger (`describeFile`) when descriptions are configured |
| `manifest_lookup`, `validate_config`, `doctor` | always | unchanged behavior, with redaction enforced |

**Compatibility of existing tool names:**
- `list_files` and `describe_file` currently do something different: query validation and config status. Keep their old behavior when the server has no configured tenant or principal. When it has one, they do the real operation, and the old fields are still returned where they make sense.
- Add `validate_list_query` and `descriptions_status` as the explicit new names of the old behaviors, and deprecate the old meaning.
- Document it in the ADR.

**Uploading local files over stdio** (`upload_local_file`) is attractive for a local operator but dangerous: it lets the model read arbitrary local files. Implement it only if you can make it safe:
- off by default;
- enabled only with `--upload-root <dir>`;
- paths are resolved and confined to that directory, with no symlink escape;
- size-capped;
- never available over HTTP.

Otherwise list it in the ADR as future work.

### 4. Resources

- Expose file metadata as resources through a template such as `filevora://files/{fileId}`, with a list operation that paginates the tenant's files. Return metadata as JSON.
- Do not return binary content as resources in this release: video and large files make this impractical.
- Optionally return text-file bodies as text resources, with a size cap.
- Expose the capability manifest and key docs (`llms.txt`) as static resources, so an agent can read them without tool calls.
- Use resource subscriptions only if they can be backed by the 1.3.0 event log cleanly. Otherwise leave them out.

### 5. Treat content as untrusted

File names, attrs, tags, descriptions, and text-file bodies are user-generated content that is returned to a model, which makes them a prompt-injection channel.

- Return them as clearly delimited data fields in `structuredContent`, never interpolated into instruction-like text.
- Do not include text bodies in list results.
- Cap string lengths.
- Document the risk in the MCP docs for hosts.

### 6. Integration with 1.3.0 and 1.5.0

- **1.3.0:** every write through MCP produces the same events and audit as HTTP, with the actor set to the principal and an additive `via: 'mcp'` marker.
- **1.5.0:** each tool call is a span `filevora.mcp.tool`, with tool name, scope, and outcome attributes. Metrics count `filevora.mcp.tool.calls` by tool and outcome. The privacy rules apply: no arguments, URLs, or content in telemetry.

### 7. Rate and size limits

Add per-session limits for tool calls per minute, maximum results per call, and maximum concurrent long operations. An agent loop must not hammer the database or start hundreds of imports. Use defaults with env overrides, and return a clear error code when a limit is hit, for example `RATE_LIMITED` with its doc page, if no existing code fits.

### 8. Stability status

- **Fixed:** the stdio transport fix, the protocol negotiation, and the security hardening.
- **`experimental` in 1.6.0** (ADR 0030 mechanism): the new data tools, the resources, the HTTP transport handler, and the scope model, because MCP itself is still evolving quickly.
- Write the promotion criteria in the ADR.
- Add MCP explicitly to `docs/stability.md`, under the public surface or as experimental, so the status of tool names and schemas is clear.

## Public API (additive)

- **New export** for the HTTP transport, for example `createFilesMcpHandler({ files, authenticate, authorize, policy, scopes?, allowedOrigins?, resourceMetadataUrl?, limits? })`. Put it either in `filevora/http` or in a new subpath `filevora/mcp`, and record the choice in the ADR. Framework adapters (`filevora/express`, `filevora/fastify`, `filevora/hono`, `filevora/next`) gain a way to mount it.
- **CLI:** `filevora mcp [--tenant] [--principal] [--scopes] [--authorize <module>] [--upload-root <dir>]`, plus `filevora mcp --list-tools --json`, which prints the tools that would be exposed with the given scopes. That is useful for review.
- **Manifest:** a generated MCP catalog listing tools, scopes, annotations, and input and output schemas. `filevora manifest --json` includes it, and the docs are generated from it.

## Configuration (additive, `FILEVORA_*` naming)

| Option | Env var | Default |
| --- | --- | --- |
| `mcp.tenant` (stdio) | `FILEVORA_MCP_TENANT` | unset (diagnostics only) |
| `mcp.principal` (stdio) | `FILEVORA_MCP_PRINCIPAL` | `mcp` |
| `mcp.scopes` | `FILEVORA_MCP_SCOPES` | `read` |
| `mcp.maxUrlTtlSeconds` | `FILEVORA_MCP_MAX_URL_TTL_SECONDS` | `900` |
| `mcp.allowedOrigins` (HTTP) | `FILEVORA_MCP_ALLOWED_ORIGINS` | none (same-origin only) |
| `mcp.rateLimitPerMinute` | `FILEVORA_MCP_RATE_LIMIT_PER_MINUTE` | `120` |
| `mcp.uploadRoot` (stdio) | `FILEVORA_MCP_UPLOAD_ROOT` | unset (disabled) |

Update the Zod schema, the env mapping, `schemas/config.schema.json`, `docs/configuration.md`, `.env.example`, the init templates, and the safe-defaults table in `docs/stability.md`. Every default is the least-privileged choice.

## Documentation

- **`docs/mcp.md`**, a new guide covering:
  - what the server offers
  - stdio vs HTTP, and when to use each
  - the identity and scope model, and why the tenant never comes from the model
  - copy-paste client configs for Claude Desktop, Claude Code, and Cursor (stdio with `--tenant` and `--scopes`)
  - mounting the HTTP handler in Express, Next, and the others behind the host's auth
  - OAuth discovery hints
  - the tool catalog (generated)
  - resources
  - untrusted-content guidance
  - limits
  - what is never exposed and why
  - migrating from the legacy `tenantId` and `env` arguments
- **`docs/agents/mcp.md`**: the short agent version. Update `docs/agents/manifest.md`, which documents the old tools.
- **Skill:** add a need → feature row: "let an AI agent work with files" → `filevora mcp` / `createFilesMcpHandler`, experimental. Add stop conditions:
  - never configure the MCP server so the model can choose the tenant
  - never enable the `delivery` or `write` scopes without the user's explicit consent
  - never expose purge, empty trash, or bulk operations through MCP
- **Other docs:**
  - README feature list
  - `llms.txt` and `llms-full.txt`
  - `docs/access-control.md` (delivery links via MCP)
  - `docs/security.md` (the threat model: prompt injection, credential leakage through links, rate limits)
  - `docs/agents/production-checklist.md`
  - `docs/compatibility.md` (the MCP protocol versions supported, and the SDK peer range if used)
  - the reference pages
  - doc pages for every new error code
- **Manifest:**
  - update the `mcp` capability
  - add `mcpServer` with status `experimental` for the new parts
  - update `filevora.integration.json` and the mapping
  - regenerate with `pnpm manifest`
- **ADR** (next free number): every decision above, plus the rejected alternatives:
  - tenant as an argument
  - Filevora as an OAuth server
  - binary resources
  - exposing destructive tools behind a confirmation flag
- **`CHANGELOG.md`, `Unreleased` (to be released as 1.6.0):**
  - Fixed: the stdio transport (newline-delimited, streaming), protocol negotiation, the server version
  - Security: `tenantId` and `env` hardening, with deprecations
  - Added (experimental): data tools, resources, the HTTP transport, scopes, limits

## Tests

Use the **official MCP TypeScript client** (dev dependency) to drive the server in tests, over stdio and over HTTP. Name files by topic (`mcp-transport.test.ts`, `mcp-auth.test.ts`, `mcp-tools.test.ts`, `mcp-resources.test.ts`, `mcp-security.test.ts`, …). Cover at least:

1. **stdio:** a real client connects, initializes, lists tools, and calls a tool **while stdin stays open**. Several concurrent requests are answered. `ping` works. Cancellation aborts a long call. Nothing but protocol messages appears on stdout.
2. **Version negotiation:** the server answers with a supported version, and `serverInfo.version` equals the package version.
3. **HTTP transport:** initialize and call through `createFilesMcpHandler` mounted in a test server. Sessions work. A bad `Origin` is rejected. An unauthenticated request gets `401` with `WWW-Authenticate` when configured.
4. **Identity:**
   - over HTTP, the principal comes only from `authenticate`;
   - over stdio, only from `--tenant` and `--principal`;
   - a `tenantId` argument that differs from the configured tenant is rejected;
   - without a configured tenant, the legacy path warns, and it is refused in production.
5. **`env`:** passed to a data tool, it is ignored or rejected and never reaches the live config. `validate_config` output never contains a seeded secret.
6. **Scopes:** with `read` only, write and delivery tools are not listed and calls fail. Each scope unlocks exactly its tools. Destructive tools never appear in any configuration.
7. **`authorize`** is called with the HTTP operation name for every tool, and a deny returns a tool error with the right code.
8. **Each tool:**
   - the happy path validates against its `outputSchema`;
   - one error path returns the right error code;
   - annotations are present and correct;
   - pagination works for list tools.
9. `get_delivery_url` caps the TTL, and the link works then expires. `trash_file` invalidates links minted earlier.
10. `import_from_url` respects the SSRF rules, sends progress notifications, and produces the same events as HTTP, with `via: 'mcp'`.
11. Resources: the template resolves, the list paginates, and text bodies are capped.
12. Untrusted content: a file named like an instruction is returned only as a data field.
13. Rate limits trigger the documented error.
14. Telemetry (1.5.0): MCP tool spans and metrics appear, with no arguments or content in them.
15. `upload_local_file`, if implemented: disabled by default; with `--upload-root`, paths outside the root and symlink escapes are rejected.
16. The package imports without the MCP SDK installed (if you chose option a), and `filevora mcp` prints the install hint.
17. The doc-honesty tests pass: every tool in the catalog is documented, and the docs no longer claim "no extra dependency" if that changed.

## Ground rules

- Additive, except the documented transport fix and security hardening. No removal of existing tools in 1.x. The legacy behaviors are deprecated, not deleted.
- No new required runtime dependency. The MCP SDK, if used, is an optional peer loaded lazily.
- Never publish. Never run `pnpm release`. Do not change the package version. The maintainer releases 1.6.0.
- Edit `capabilities.hand.json` and regenerate. Never edit generated files by hand.
- `pnpm run ci`, `pnpm test` (with `REDIS_URL`), `pnpm test:docker`, and `pnpm run recipes` must pass. Add a recipe that runs an MCP client against `filevora mcp` end to end.
- Commit in logical steps, in this order:
  1. the transport fix and protocol negotiation, with tests against the official client
  2. the identity and scope model, and the legacy hardening
  3. read tools and resources
  4. write and delivery tools
  5. the HTTP transport handler and framework mounting
  6. limits, telemetry, and events integration
  7. the manifest catalog, docs, and skill
  8. CHANGELOG

## Final report

At the end, report:

- what changed, per commit
- the final tool catalog with scopes and annotations
- the result of testing with the official client (and MCP Inspector, if you used it)
- how the legacy `tenantId` and `env` uses behave now
- every deviation from this prompt and why
- open questions for the maintainer, for example: should `upload_local_file` ship, and what criteria will promote the MCP data tools out of `experimental`?
