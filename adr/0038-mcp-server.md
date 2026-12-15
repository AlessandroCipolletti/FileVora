# ADR 0038: MCP server with explicit identity, scopes, and Streamable HTTP

Status: Accepted (stdio transport, protocol negotiation, diagnostic tools, and the identity rule are stable; data tools, resources, `filevora/mcp`, scopes, and limits are experimental)  
Date: 2026-12-14  
Related: [ADR 0029](0029-safe-defaults-1.0.md), [ADR 0030](0030-experimental-features.md), [ADR 0032](0032-stability-policy.md), [ADR 0033](0033-trash-and-restore.md), [ADR 0034](0034-tenant-usage-and-quotas.md), [ADR 0035](0035-jobs-and-event-log.md), [ADR 0036](0036-hls-output.md), [ADR 0037](0037-observability-opentelemetry.md)

## Context

Up to 1.5.0, `filevora mcp` was a diagnostic helper in one file (`src/mcp/stdio.ts`, about 540 lines) with twelve tools. Verified on the 1.5.0 commit:

- The stdio loop read stdin to EOF and used `Content-Length` framing. MCP stdio is newline-delimited JSON-RPC, so an official client that keeps stdin open never finished `initialize`.
- `initialize` answered a hard-coded `protocolVersion: '2024-11-05'` and `serverInfo.version: '0.1.0'`, with no negotiation and no `ping`.
- Results were text only: no `structuredContent`, no `outputSchema`, no annotations, no pagination.
- Seven tools (`semantic_search_files`, `get_usage`, `list_jobs`, `get_job`, `list_events`, `retry_job`, `get_hls_info`) took `tenantId` from the model, and an `env` argument was merged over `process.env` into a live configuration. A model could read or write another tenant's data, and point the server at a database, Redis, or S3 endpoint of its choice. `validate_config` returned the unredacted resolved configuration (signing secrets, S3 keys, the Gemini key, database passwords). `retry_job` is a write and had no gate.
- `list_files` only validated a query and `describe_file` only reported configuration status.

The MCP specification moved on. Revision `2026-07-28` ("modern") removed the `initialize` handshake (per-request `_meta`, mandatory `server/discover`), protocol sessions and `Mcp-Session-Id`, `ping`, and `resources/subscribe` (replaced by `subscriptions/listen`), and added `Mcp-Method`/`Mcp-Name` headers, cache fields, and new error codes. Most deployed clients still speak the 2024–2025 revisions ("legacy") through `initialize`. A server has to serve both eras.

SDK options in December 2026: `@modelcontextprotocol/sdk` 1.32 (v1) speaks the legacy era only and has heavy runtime dependencies (express, hono, cors, jose, ajv, express-rate-limit). `@modelcontextprotocol/server` 2.5.0 (v2) depends only on `@modelcontextprotocol/core`, `zod` 4, and `@opentelemetry/api` 1.9, serves both eras from one server factory (`serveStdio` and the web-standard `createMcpHandler`), and leaves Host/Origin validation and authentication to the host.

## Decision

1.6.0 turns `filevora mcp` into an MCP server that an agent can use to work with one tenant's files: list, search, and inspect files; import from a URL and create text files; mint short-lived delivery links; manage tags, attrs, visibility, trash, and jobs; read usage and events. The tenant, principal, and configuration come from the server (stdio) or the host's authentication (HTTP), never from tool arguments. The capability `mcpServer` stays `tested`; the new feature id `mcpDataTools` is `experimental`. The tool, resource, scope, and limit catalog is pure data in `packages/filevora/src/mcp/catalog.ts`; the manifest (`catalog.mcp`) and the tool tables of [docs/mcp.md](../docs/mcp.md) are generated from it. The user guide is [docs/mcp.md](../docs/mcp.md), the agent guide [docs/agents/mcp.md](../docs/agents/mcp.md).

### D1. The official SDK v2, as an optional peer, loaded lazily

`@modelcontextprotocol/server` `^2.5.0` is an optional peer dependency (`peerDependenciesMeta.optional`) and a devDependency; `@modelcontextprotocol/client` `^2.5.0` is a devDependency only (tests, recipe). Only `src/mcp/sdk.ts` loads the SDK, through `createRequire` (the CommonJS build), on first use. The package imports cleanly without it: `filevora mcp` prints `filevora mcp needs the optional peer @modelcontextprotocol/server (^2.5.0). Install it: npm i @modelcontextprotocol/server` and exits 1, `createFilesMcpHandler` throws `INVALID_CONFIG` with the same hint, and `filevora mcp --list-tools --json` works from the catalog alone. An installed 2.0–2.4 (no `serveStdio`/`legacy` options) is refused with the same kind of hint. Tool schemas are plain JSON Schema wrapped with the SDK's `fromJsonSchema`, so no zod 4 type crosses into Filevora (which stays on zod 3) and no SDK type reaches a public declaration (tested). Servers are always built and served from the same loaded SDK object, because `serveStdio` and `createMcpHandler` check `instanceof McpServer` against their own build. Why: the 2026-07-28 revision rewrote the base protocol while clients still speak the 2025 era; a hand-rolled dual-era implementation is the "subtly wrong" risk, and v2 serves both from one factory with a small footprint that only hosts using MCP install.

### D2. Transports: newline-delimited stdio and stateless Streamable HTTP

stdio uses `serveStdio(factory, { legacy: 'serve' })`: newline-delimited, streaming, concurrent requests, cancellation through `notifications/cancelled` (the handler's abort signal), progress notifications, and `ping` in the legacy era. stdout carries only protocol messages: the SDK logger is pointed at stderr (its default `console.debug` writes to stdout), and while serving every stdout-printing `console` method is redirected to stderr so chatty dependencies cannot corrupt the stream. The process exits 0 on stdin EOF, `SIGTERM`, and `SIGINT`, with a 5-second backstop so a tool call stuck on a silent socket cannot keep it alive. HTTP uses `createMcpHandler(factory, { legacy: 'stateless' })` inside Filevora's `createFilesMcpHandler` (D15), which owns Host/Origin validation, the body cap, authentication, scopes, limits, and protected-resource metadata.

### D3. Protocol versions are negotiated by the SDK

Served: `2026-07-28` (modern, per request through `server/discover`) and the SDK's legacy list `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`, `2024-10-07` (through `initialize`). `serverInfo` is `{ name: 'filevora', version: FILEVORA_VERSION }`. `MCP_PROTOCOL_VERSIONS` in the catalog mirrors the SDK and a test compares it with what the SDK answers, so the manifest can list the revisions without loading the SDK. On stdio, `server/discover` reports only the modern revision; legacy revisions are negotiated by `initialize`.

### D4. No protocol sessions

The current revision removed protocol sessions, so the HTTP handler issues no `Mcp-Session-Id` and serves the legacy era statelessly (a fresh server per request; legacy `GET`/`DELETE` answer 405 with `Allow: POST`). The per-request runtime is looked up through a `WeakMap` keyed by the request's `authInfo` object, so nothing outlives the request. `subscriptions/listen` is refused in-band (`maxSubscriptions: 0`, D11). The prompt's "per-session" limits become per principal (D16).

### D5. Identity comes from the server, never from the model

stdio: the identity is `{ principal: { id: principal ?? 'mcp', tenantId: tenant }, ownerId: owner }` from `filevora mcp --tenant <id> [--principal <id>] [--owner <id>]` or `FILEVORA_MCP_TENANT` / `FILEVORA_MCP_PRINCIPAL` / `FILEVORA_MCP_OWNER` (flags win), fixed for the process. Values are 1 to 256 characters without control characters; `--principal`/`--owner` without `--tenant` is `INVALID_CONFIG`. Unknown `filevora mcp` flags are refused (a typo such as `--tenat acme` would otherwise start a server without identity), and errors never echo a value. HTTP: the principal is the host's `authenticate(request)` (the same callback as `createFilesHandler`); `id` and `tenantId` are read once and must be 1 to 256 characters without control characters, else 401. The owner comes from the host `policy`. Tool modes are `diag` (always listed, no identity) and `data` (listed when the scope is granted, acts on the identity). Without a stdio tenant, data tools stay listed with the description prefix `Requires a server-configured tenant.` and a call returns the new error `MCP_IDENTITY_REQUIRED` (401, not retryable, actions `configure_tenant` and `use_http_auth`) without opening a service. Over HTTP the code cannot occur: no principal is a 401 before any tool runs. Why list them: an unlisted tool gives the model an anonymous unknown-tool error and no way to tell the user what to configure.

### D6. The `tenantId` argument is removed

The seven tools that took `tenantId` keep their names and lose the property. There is no deprecation warning, legacy mode, development fallback, or "an equal value is ignored" rule. Every input schema is closed (`additionalProperties: false`). Input is validated before any handler runs by Filevora's own dependency-free validator (`src/mcp/validate.ts`), passed to the SDK through the `fromJsonSchema` validator hook and used by the dispatcher too, so both paths answer the same text: `Input validation error: Invalid arguments for tool <tool>: <property> is not accepted. tenantId, ownerId and env are not tool arguments since Filevora 1.6.0; configure the server (see docs/errors/MCP_IDENTITY_REQUIRED.md).` `tenantId`, `ownerId`, and `env` are refused at any depth unless declared (attr maps excepted: an attr key named `env` is user data, as over HTTP). The validator supports a closed keyword subset (type, properties, required, additionalProperties, items, enum, minLength, maxLength, minimum, maximum, maxItems, anyOf, maxProperties, propertyNames, `format: uri`, description); a catalog schema with another keyword fails at registration. Unknown keys are echoed only when identifier-shaped, values never. `retry_job` moves to scope `write`.

### D7. The `env` argument is removed; diagnostics check the server's own configuration

No tool declares `env`, including `validate_config`, `doctor`, `validate_list_query`, and `descriptions_status`: a model-chosen environment would let `doctor` probe or migrate a database, Redis, or S3 endpoint of the model's choice. Nothing in `src/mcp` merges anything into a configuration. `validate_config` returns `redactConfig(config)` or `{ ok: false, error }` (like `filevora config validate --json`, it shows `mcp.tenant` and `mcp.owner`: they are identifiers of the identity the server already acts as, not secrets; only `--list-tools` reduces them to `tenantConfigured`/`ownerConfigured`); `doctor` output goes through `redactReport`, which keeps every check but replaces secret-named keys and credential-shaped substrings. Defence in depth: every MCP result (text and `structuredContent`, success and error) and the server's stderr are scrubbed of the server's own secret values (signing secrets, S3 secret key and session token, Gemini key, webhook secret, URL passwords, header values), and error results are also pattern-redacted. The redaction patterns were widened in the same release (passwords containing `@` or `/`, token-as-user URLs, `Basic`, JWTs, `ASIA` keys, GitHub tokens, secret-named `NAME=value` and JSON pairs).

### D8. Scopes group the tools

`read` (default), `write`, `delivery`. A scope controls which tools and file resources are registered (listed and callable); `authorize` still decides every call. A tool outside the granted scopes is not registered, so a call gets the SDK's unknown-tool error. stdio: `--scopes` / `FILEVORA_MCP_SCOPES`. HTTP: `scopes` is an array or a per-principal function, default `['read']` (not `mcp.scopes`); an unknown scope or a throwing function is a generic 500. `delivery` is separate from `write` because a link is a bearer credential that can leave the conversation.

### D9. Authorization and the delivery base URL

Every data call (with an identity) runs `authorize({ principal, operation, file: null, via: 'mcp', tool, resource? })` with the HTTP route's operation name; a deny or a throw is `FORBIDDEN` without echoing anything. Only a literal `true` allows. The hook gets a frozen copy of the principal, and a hook that never settles cannot hold a cancelled call. `get_usage` for another owner also checks `usage.read.owner`, as HTTP does. `policy` (quotas, owner) is the host's on HTTP; on stdio the default allows within the scopes with no policy, and `filevora mcp --authorize <module>` loads `authorize(input)` and optionally `policy({ principal })` from a path or `file:` URL (never a package name, `data:`, or `https:`), loaded once, failing closed. Delivery links need an absolute base URL of the host's files handler: the HTTP option `deliveryBaseUrl` (string or `(request) => string`), else `FILEVORA_PUBLIC_BASE_URL`. Neither, or one with credentials, a query, or a fragment, is `INVALID_CONFIG` (never the service's `http://localhost` fallback, never the configured value in the message).

### D10. Returned content is untrusted

File names, attrs, tags, descriptions, event payloads, and text bodies are a prompt-injection channel. Tool results are allowlisted projections (`src/mcp/project.ts`: `FileSummary`, `FileDetail`, jobs, events, usage, HLS info), never spreads of service records; `metadata` and text bodies never appear in list or get results. User strings appear only inside `structuredContent` fields, capped (name 256, attr value 1024, tag 128, short description 1024, long description 4096 code points; arrays ≤ 100; `truncated: true` when a cap applied), with C0/C1 controls and bidi overrides stripped. The text block is a fixed sentence that never interpolates user content (delivery tools add the server-minted link). Job error messages and event payload strings additionally lose URLs, storage keys, and credential-shaped text, and payload keys that name URLs, secrets, tokens, signatures, or keys are dropped in any casing. Output schemas are closed: a field that reaches `structuredContent` without being declared turns the success into an error (a leak tripwire); clients that cache schemas across upgrades must refetch `tools/list`. Pagination cursors are keyset positions, not tenant-bound: every query filters by the server's tenant, so a foreign cursor only pages the caller's own rows. Tool annotations follow the MCP definitions honestly: `destructiveHint` means "not only additive" (so `set_tags`, `set_attrs`, `set_visibility`, `trash_file`, `describe_file`, and `reprocess_file` are destructive), `openWorldHint` marks external effects (Gemini, URL fetches, public links). The final table is the generated one in [docs/mcp.md](../docs/mcp.md#tool-catalog-generated).

### D11. Resources: metadata and text, no binaries, no subscriptions

Templates `filevora://files/{fileId}` (JSON, the `get_file` projection; `resources/list` pages through the tenant's files with `nextCursor`) and `filevora://files/{fileId}/text` (`text/plain`, not listed, capped at `mcp.maxTextBytes` on a character boundary with `_meta` `filevora/truncated` and `filevora/totalBytes`); statics `filevora://manifest` and `filevora://docs/llms.txt` (the npm package now ships `llms.txt`). Templates need an identity and scope `read`; statics need neither. The SDK's `resources/list` cannot page templates, so Filevora registers low-level `resources/list` and `resources/read` handlers: every unreadable URI (unknown, other tenant, trashed, malformed, a file without text, no identity) gets one identical not-found error (`-32602`) with the URI sanitized and capped, and `authorize` runs before the file is read, so a deny (`-32600` `FORBIDDEN`, the same for every URI) never reveals existence. Cache hints are explicit `ttlMs: 0`, `cacheScope: 'private'` (results are per principal). No binary content (video and large files make it impractical). No subscriptions: `resources/subscribe` is gone in 2026-07-28 and backing `subscriptions/listen` with the event log is future work.

### D12. Telemetry

One internal span `filevora.mcp.tool` per tool call and resource operation (attributes `filevora.mcp.tool`, `filevora.mcp.scope`, `filevora.mcp.transport`, `filevora.outcome`, `filevora.error.code`; `filevora.tenant.id` under the 1.5.0 rules), the counter `filevora.mcp.tool.calls`, and the counter `filevora.mcp.limit.unavailable` (D16). Tool attribute values are the closed catalog names plus `resource.file`, `resource.text`, `resource.list`, `resource.static`. Service spans nest under the MCP span. No arguments, URLs, content, request headers, or principal ids. The SDK's own OpenTelemetry instrumentation stays off. Calls refused by input validation run before the dispatcher and are neither traced nor counted (cheap to reject, no service work).

### D13. Events carry `via: 'mcp'`

Writes through MCP call the same service methods as HTTP, so they produce the same events with `actor` = the principal id. The dispatcher sets an `AsyncLocalStorage` origin (`src/events/origin.ts`) and the only event-row writer adds `payload.via = 'mcp'` to stored rows (additive under [ADR 0031](0031-versioned-events-and-webhooks.md)). Webhook bodies are unchanged. Rows the queue worker writes later (processing after an import without `wait`) have no `via`: the origin does not cross the queue.

### D14. Capability status: `mcpServer` stays tested, `mcpDataTools` is experimental

The prompt asked to add `mcpServer` as experimental. `mcpServer` already exists as `tested`; downgrading it would be a regression in the manifest for the transport and diagnostics, which are now more solid than before. The new parts get their own experimental feature id, `mcpDataTools`.

### D15. Public surface: `filevora/mcp` and HTTP hardening

A new subpath `filevora/mcp` (not `filevora/http`) keeps the SDK-backed code out of the main HTTP module, matches the CLI command, and lets the manifest list it separately. Exports: `createFilesMcpHandler`, `MCP_TOOL_NAMES`, and the types `McpHandlerOptions`, `McpHttpAuthorizeInput`, `McpHttpHandler`, `McpProtectedResourceOptions`, `McpToolDescriptor`, `McpLimits`, `McpScope`, `McpAuthorizeInput`, all `@experimental`. `filevora/next` gains `createNextMcpHandlers`; `expressMiddleware`, `fastifyPlugin`, and `honoHandler` accept any `(request: Request) => Promise<Response>`. The handler pipeline: RFC 9728 metadata at `/.well-known/oauth-protected-resource` (no auth) → Host allowlist → Origin check → `POST` only → body cap (default 1 MiB, declared or streamed, before `authenticate`) → `authenticate` (401 with `WWW-Authenticate: Bearer [resource_metadata="…"]`) → scopes → batch rule → SDK. The Host default is loopback plus the hostnames of `FILEVORA_PUBLIC_BASE_URL`, a string `deliveryBaseUrl`, the allowed origins, and the protected-resource URLs (a handler sees no socket, and Node adapters build the request URL from the Host header, so "the request URL's host" protects nothing); `allowedHosts` replaces it. `Origin: null` and non-http(s) origins are refused; same-origin compares the Origin's host with the Host header; without an Origin, a `Sec-Fetch-Site` other than `same-origin`/`none` is refused. Compressed bodies are 415. JSON-RPC batches are accepted only for revisions that still allow them (2025-03-26 and older). A body that a parser already consumed is `INVALID_CONFIG` ("mount the Filevora handler before any body parser"), never an empty body. Filevora is not an OAuth authorization server: the host's `authenticate` validates whatever bearer it uses; Filevora only advertises host-provided metadata.

### D16. Limits, shared through Redis on HTTP

- **What.** `rateLimitPerMinute` (default 120) counts tool calls and resource reads per principal key; `maxConcurrentOperations` (default 2) counts long operations (`describe_file`, `import_from_url`, `reprocess_file`, `upload_local_file`, and any call with `wait: true`); `maxResults` (default 50) clamps every `limit` and `maxResults` argument (reported as `meta.limit`). Over a limit is the tool error `RATE_LIMITED` (429, retryable, `details { limit, retryAfterSeconds }`); for resources a JSON-RPC error with the same data. There is no transport-level 429. The budget is checked before `authorize`, so a flood never reaches the host callback; HTTP authentication runs earlier still, so a principal can only exhaust its own budget. `createFilesMcpHandler({ limits })` overrides the settings per handler.
- **Key.** `sha256(tenantId + NUL + principalId)`, first 32 hex characters: raw tenant and user ids never appear in Redis. Keys `filevora:mcp:rl:{k}` and `filevora:mcp:cc:{k}`, with `{k}` as a Redis Cluster hash tag so each script touches one slot.
- **Rate.** A sliding-window counter in one hash (`w` window index, `c` current count, `p` previous count), one atomic Lua script on the server clock (`TIME`), `weighted = p × (1 − elapsed/window) + c`; denied calls are not counted; the key expires two windows after its last write. `retryAfterSeconds` is computed from the window. Deviation from the planning sketch (one key per window index): one hash per principal is fewer keys and the same math.
- **Concurrency.** A sorted set of lease ids scored by expiry: acquire drops expired leases, admits when below the maximum (`ZADD` + `PEXPIRE` 60 s), renews every 20 s while the operation runs (unref'd timer), releases with `ZREM` in `finally`. A crashed instance's slots free themselves within a lease.
- **Connection and latency.** One lazily created ioredis connection per limiter (per handler; never per call, never the BullMQ connection; `enableOfflineQueue: false`, `retryStrategy: () => null`), scripts through `EVALSHA` with the `EVAL` fallback on `NOSCRIPT`. Every round trip is bounded at 250 ms; the TCP/TLS connect runs in the background with a 1 s watchdog, so a slow first connect costs one bounded call, not a permanent outage. No `SCAN` or `KEYS` anywhere; every key carries a TTL.
- **Failure.** A Redis error or timeout opens a 5 s circuit (no Redis call while open, one stderr warning per opening without URL or key). The decision while Redis is unavailable is `FILEVORA_MCP_LIMITS_ON_REDIS_ERROR` / `mcp.limitsOnRedisError`: `allow` (default, fail-open) or `deny` (`RATE_LIMITED`, `retryAfterSeconds: 5`). Every degraded decision increments `filevora.mcp.limit.unavailable`. **Why fail-open by default:** the limiter protects against a runaway agent, not against authentication or authorization bypass. Every call is still authenticated, authorized, scoped, and bounded by `maxResults`, the TTL cap, and the service's quotas. Redis being down already stops the processing queue, so failing closed would turn a Redis blip into a full MCP outage without protecting any data. Hosts that prefer strict limits set `deny` and alert on the metric.
- **Redis version.** `TIME` before a write needs effects replication: Redis ≥ 5 (the default there, the only mode since 7). Filevora and BullMQ already need a modern Redis.
- **stdio** keeps the budget in memory: one operator, one process, one identity.

### D17. `list_files` and `describe_file` change meaning

Both become data tools that run the real operation: `list_files` is `files.list` (scope `read`; the query fields at top level; returns the parsed `query` echo), `describe_file` is `files.describeFile` (scope `write`; returns `descriptionsReady`). The old meanings move to the diagnostic tools `validate_list_query` (query validation against the server's configuration) and `descriptions_status` (description configuration status). There is no dual mode keyed on whether a tenant is configured: a tool that silently does different things depending on server setup is worse for a model than a renamed tool.

### D18. `upload_local_file`: shipped, off by default, confined

stdio only, scope `write`, registered only when `--upload-root` / `FILEVORA_MCP_UPLOAD_ROOT` names an existing directory other than the file system root (checked at startup, also for `--list-tools`; the path is never echoed). Never registered by the HTTP handler. A path is relative to the root and goes through: lexical rules (no control characters, backslash, absolute or drive paths, or `..` segment, also after NFKC) → name rules per segment (default-ignorable code points stripped, NFKC, lower case; any segment starting with a dot, OpenSSH private keys, `*.pem`/`*.key`/`*.p12`/`*.pfx`/`*.p8`/`*.ppk`/`*.jks`/`*.keystore`/`*.kdbx`/`*.kdb`, `credentials`, `*_accesskeys.csv`, and Windows 8.3 names refused) → root device/inode unchanged → `realpath` strictly inside the root, resolved segments re-checked → `lstat` regular file with one link → `open(O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY)` → `fstat` device/inode equal to the `lstat` → a second `realpath` equal → `stat` equal to `fstat` → on Linux `/proc/self/fd` equal to the path. Every refusal answers one identical `FORBIDDEN`. Size ≤ `min(mcp.maxUploadBytes, defaults.maxFileBytes)` (default 100 MiB); a file that changes while read aborts the upload (`UPLOAD_SIZE_MISMATCH`); cancel aborts it too. **Documented limits:** the symlink/rename race is narrowed, not closed; a local attacker with write access inside the root who swaps a parent directory at exact moments is outside the threat model (Linux closes it through `/proc/self/fd`); bind mounts inside the root are the operator's choice; Windows is weaker (no `O_NOFOLLOW`). The model can read any allowed file inside the root, so the root must hold only what the operator would hand to the model. Plain text files are uploaded with `create_text_file`.

### D19. No webhook arguments over MCP

`import_from_url` and every other tool never accept a webhook URL or secret: a model-chosen webhook is an exfiltration channel. Hosts keep `FILEVORA_WEBHOOK_URL`. URL imports apply exactly the SSRF rules of `POST /files/from-url` (the 1.6.0 review widened the shared address check to benchmarking, documentation, and IPv6 transition ranges that embed a blocked IPv4 address, and to the Oracle and Azure host endpoints).

### D20. Stability and promotion criteria

Stable from 1.6.0 (semver-covered, feature `mcpServer`): the `filevora mcp` stdio transport, protocol negotiation, the diagnostic tools `manifest_lookup`, `validate_config`, `doctor`, `validate_list_query`, `descriptions_status` (precisely: their names, that the stdio server always lists them, their arguments — `manifest_lookup.section` and `validate_list_query.query`, none for the other three — and the required fields of their `structuredContent`: `manifest_lookup` `{ section, value }` with the text being the section value as in 1.5.0, `validate_config` `{ ok }` plus `config` or `error`, `validate_list_query` `{ endpoint, descriptions, query }`, `descriptions_status` `{ ready }`, `doctor` the redacted report in the shape of `filevora doctor --json`; titles, descriptions, annotations, and optional fields may change in a minor, and the values follow the rules of the surface they mirror: the manifest schema, the configuration, the doctor checks), the identity rule (no tool accepts `tenantId`, `ownerId` as identity, or `env`; identity comes from the server's configuration (`--tenant`, `--principal`, `--owner`, or `FILEVORA_MCP_TENANT`, `FILEVORA_MCP_PRINCIPAL`, `FILEVORA_MCP_OWNER` and their options `mcp.tenant`, `mcp.principal`, `mcp.owner`, which are therefore stable too) or from `authenticate`), and the error code `MCP_IDENTITY_REQUIRED`. Experimental (feature `mcpDataTools`, [ADR 0030](0030-experimental-features.md)): the data tools with their names, input and output schemas, and annotations; the resources and their URIs; `filevora/mcp` and `createNextMcpHandlers`; scopes; limits, including the Redis key layout and the `RATE_LIMITED` details (`limit`, `retryAfterSeconds`); the other `FILEVORA_MCP_*` variables and `mcp.*` options; the `mcp-*` doctor checks; the MCP telemetry names. **Promotion criteria (accepted by the maintainer):** `mcpDataTools` moves to `tested` in a later minor when (1) two minor releases pass without a breaking change to a data tool's name or input/output schema, (2) one production host runs the HTTP handler behind real authentication, (3) a conformance run against the then-current MCP revision passes, and (4) no security issue against the MCP surface is open. Promotion follows ADR 0030: update `capabilities.hand.json`, drop the experimental markers and the allowlist entry, run `pnpm manifest`, record it in the CHANGELOG.

### D21. Diagnostics are stdio-only, except `manifest_lookup`

Over HTTP, `validate_config`, `doctor`, `validate_list_query`, and `descriptions_status` are not registered: they reveal server internals, and `doctor` applies idempotent migrations and probes services. `manifest_lookup` and the static resources are served on both transports. The catalog field `transports` records it.

### D22. A one-time security exception to the stability policy

See the section [Security exception to the stability policy](#security-exception-to-the-stability-policy) below.

### D23. `--owner`

`mcp.owner` / `FILEVORA_MCP_OWNER` / `--owner <id>` maps to `RequestContext.ownerId`: the owner of files created through MCP, the quota owner, and the default `get_usage` owner. It is distinct from `--principal`, the actor id in events and the `authorize` input. Both are optional; `--tenant` alone is enough. It exists because the maintainer's migration wording is `filevora mcp --tenant … --owner …`.

## Security model

| Threat | Mitigation |
| --- | --- |
| Prompt injection through file names, attrs, tags, descriptions, event payloads, text bodies | Allowlisted projections; user content only in `structuredContent` fields, capped, control and bidi characters stripped; fixed text summaries; untrusted-content note in descriptions; text bodies only through the capped text resource (D10, D11). Hosts should never auto-approve `write` or `delivery` tools. |
| Credential leakage through delivery links | Separate `delivery` scope; TTL capped by `FILEVORA_MCP_MAX_URL_TTL_SECONDS` (default 900 s); links only to the configured files handler; trashing invalidates links; links never in events, logs, or telemetry (D8, D9, D12). |
| Model-chosen tenant | No `tenantId` argument anywhere; identity from flags, env, or `authenticate`; one stdio process serves one tenant (D5, D6). |
| Model-chosen configuration | No `env` argument; diagnostics read the server's own configuration; outputs redacted and scrubbed of the server's secret values (D7). |
| SSRF through URL import | The service's checks for every hop (scheme, credentials, address classes, pinned DNS lookup, redirect limit); no webhook arguments (D19). |
| Agent loops | Per-principal rate and concurrency limits, `maxResults` clamps, bounded waits (D16). |
| Local file exfiltration (`upload_local_file`) | Off by default; explicit root; confinement chain with post-open identity checks; hidden, key, credential, hard-linked, and non-regular files refused; the documented residual race (D18). |
| Destructive actions | Permanent delete, purge, empty trash, bulk retry, job cancel, retention cleanup, events replay, metadata import/export, webhook registration, URL revocation, and configuration changes are not tools in any scope (`MCP_NEVER_EXPOSED`). |
| Cross-site or DNS-rebinding requests to the HTTP endpoint | Host allowlist, Origin and Fetch-Metadata checks, `POST` only, body cap, authentication before any tool (D15). |
| Telemetry or log leakage | No arguments, URLs, content, or principal ids in spans and metrics; no request data logged (D12). |

## Limits design

Summarised from D16 for operators: HTTP budgets are shared by every handler instance through `REDIS_URL` under `filevora:mcp:` (two keys per active principal, each with a TTL); one extra Redis round trip per call, two for long operations, each bounded at 250 ms; a 5 s circuit after a failure; fail-open by default with `filevora.mcp.limit.unavailable` to alert on, `deny` to fail closed; Redis ≥ 5. stdio budgets are per process. Resource reads share the call budget. The catalog constant `MCP_LIMITS_SPEC` (`catalog.mcp.limits` in the manifest) is the reference for these numbers, and the limiter takes its defaults from it.

## Compatibility

What changed for existing `filevora mcp` users:

1. The stdio framing is newline-delimited JSON-RPC. `Content-Length` framing is gone; every spec-compliant client works (the 1.5.0 server never completed `initialize` with a client that kept stdin open).
2. The `tenantId` argument is removed from `semantic_search_files`, `get_usage`, `list_jobs`, `get_job`, `list_events`, `retry_job`, and `get_hls_info`, and `env` from every tool; `ownerId` is accepted only as the `get_usage` filter. Such a call fails input validation with the hint quoted in D6.
3. Data tools need a configured identity: `filevora mcp --tenant <id>` (or `FILEVORA_MCP_TENANT`) on stdio, `authenticate` over HTTP. Without one they return `MCP_IDENTITY_REQUIRED`.
4. `retry_job` needs scope `write` (`--scopes read,write`); it is not listed by default.
5. `list_files` and `describe_file` run the real operations; the old meanings are `validate_list_query` and `descriptions_status`.
6. `validate_config` and `doctor` take no arguments, check the server's own configuration, and redact secrets; `validate_config` on a broken configuration answers `{ ok: false, error }`.
7. Tool results gained `structuredContent` and output schemas; data tools' text is a fixed summary, with the data in `structuredContent`.
8. Unknown `filevora mcp` flags exit 1 with `INVALID_CONFIG` (1.5.0 ignored them), so a typo such as `--tenat` never starts a server without the intended identity.
9. The data tools, including the ones that existed in 1.5.0, are part of the experimental `mcpDataTools`. Their inputs gained bounds (`fileId` at most 128 characters, `limit` an integer from 1 to 100, enums for status filters, capped strings and arrays), and page sizes and the `semantic_search_files` total are clamped by `FILEVORA_MCP_MAX_RESULTS` (default 50, reported as `meta.limit`). `list_events.types` still accepts the 1.5.0 comma-separated string.

Items 2 to 9 are the breaking changes recorded in the exception below. Item 1 is a fix: the 1.5.0 framing never completed `initialize` with a spec-compliant client, so no working client depended on it.

The migration guide is [docs/mcp.md#migrating-from-15](../docs/mcp.md#migrating-from-15); the CHANGELOG for 1.6.0 opens with a `Breaking (security)` section.

## Security exception to the stability policy

[docs/stability.md](../docs/stability.md) ([ADR 0032](0032-stability-policy.md)) says that removing or renaming public items is a major-version change ("Semantic versioning rules"), and that deprecated items keep working for at least one minor release and are removed only in the next major ("1.x deprecation policy"). It has no security exception that allows a breaking change in a minor. MCP tool arguments are not enumerated in the public list, but they are the documented behaviour of the covered `filevora mcp` command, so 1.6.0 treats their removal as breaking.

1.6.0 breaks, without a deprecation window:

1. the `tenantId` argument of `semantic_search_files`, `get_usage`, `list_jobs`, `get_job`, `list_events`, `retry_job`, and `get_hls_info`, and the `env` argument of every tool, are removed;
2. data tools require a server-configured (stdio) or authenticated (HTTP) identity and otherwise return `MCP_IDENTITY_REQUIRED`;
3. `retry_job` requires the `write` scope;
4. `list_files` and `describe_file` run the real operations instead of query validation and configuration status;
5. `validate_config` and `doctor` take no arguments, `validate_config` returns a redacted configuration, and on a broken configuration it answers `{ ok: false, error }` instead of an error result;
6. the text of `get_usage`, `list_jobs`, `get_job`, `list_events`, and `retry_job` (and of the already experimental `semantic_search_files` and `get_hls_info`) is a fixed summary instead of the service JSON; the data is in `structuredContent` as allowlisted projections, the inputs are bounded and page sizes clamped (Compatibility, item 9), and these tools move into the experimental `mcpDataTools`;
7. unknown `filevora mcp` flags are refused with `INVALID_CONFIG`.

Why no deprecation window: a model-chosen tenant is a cross-tenant read and write, and a model-chosen `env` lets the model point `doctor` and the data tools at arbitrary endpoints and databases and read back unredacted secrets. Every additional release that keeps either path keeps the hole open for every installation, and a deprecation warning on stderr protects nobody, because the party choosing the arguments is the model, not the operator. Items 2 to 7 follow from the same fix: identity-bound tools must stay listed without an identity argument (2), a write must not hide in the read scope (3), a tool must not do different things depending on server setup (4, D17), diagnostics must not return secrets (5), raw service records in tool text carried file metadata, text bodies, and event payloads into the model's context (6, D10), and an identity flag lost to a typo would start a server without the intended identity (7).

Approved by the maintainer on 2026-12-14 as a one-time exception. It does not amend ADR 0032 or create a general security exception: a future policy change needs its own ADR. The release stays a minor (1.6.0). The exception is listed under "Recorded exceptions" in [docs/stability.md](../docs/stability.md), and users follow [the migration guide](../docs/mcp.md#migrating-from-15).

## Rejected alternatives

- **The tenant as a tool argument**, including as a deprecated, development-only, or "equal value ignored" fallback. Any path that lets the model name the tenant is a cross-tenant hole.
- **`env` as a hypothetical-configuration argument for diagnostics.** It lets `doctor` probe or migrate a model-chosen database; the operator can run `filevora doctor` with any environment from a shell.
- **Filevora as an OAuth authorization server.** Hosts already authenticate their users; Filevora validates nothing itself and only advertises host-provided protected-resource metadata.
- **Binary resources.** Video and large files make them impractical; delivery links serve bytes.
- **Destructive tools behind a confirmation flag.** The model sets the flag.
- **SDK v1 (`@modelcontextprotocol/sdk`).** Legacy era only and heavy runtime dependencies.
- **A hand-rolled transport.** Dual-era negotiation, HTTP header rules, and cache fields would have to be re-implemented and kept in step with a fast-moving specification.
- **Per-instance in-memory limits for HTTP.** A host with N instances would allow N times the budget, and a load balancer makes the effective limit unpredictable.
- **Fixed-window rate limiting only.** Allows twice the budget at window edges.
- **`SCAN`-based limiter cleanup.** Expensive on shared Redis and unnecessary when every key has a TTL.
- **`resources/subscribe`.** Removed in 2026-07-28; `subscriptions/listen` is future work.
- **Webhook arguments on tools.** An exfiltration channel (D19).
- **Changing `mcpServer` to experimental.** A regression for the parts that became more solid (D14).

## Deviations from the feature prompt

- `mcpDataTools` is a new experimental feature instead of an experimental `mcpServer` (D14).
- No protocol sessions, as the 2026-07-28 revision requires; limits are per principal instead of per session (D4, D16).
- Data tools are listed without a tenant so `MCP_IDENTITY_REQUIRED` is reachable; only diagnostics work (D5).
- The prompt deprecated `tenantId` on `semantic_search_files` only, with a legacy mode until 2.0. The removal applies to all seven tools that took it, with no legacy mode, because all seven had the same hole (D6, D22).
- `env` is removed from the diagnostic tools too, not kept for hypothetical configurations (D7).
- `list_files` and `describe_file` have no dual mode keyed on configuration (D17).
- The prompt labels every new `FILEVORA_MCP_*` variable experimental. `FILEVORA_MCP_TENANT`, `FILEVORA_MCP_PRINCIPAL`, and `FILEVORA_MCP_OWNER` (options `mcp.tenant`, `mcp.principal`, `mcp.owner`) are stable instead: they are how the stable identity rule is configured (D20), and the migration guide tells 1.5 users to rely on them.
- Extra environment variables beyond the prompt's table: `FILEVORA_MCP_OWNER`, `FILEVORA_MCP_MAX_RESULTS`, `FILEVORA_MCP_MAX_CONCURRENT_OPERATIONS`, `FILEVORA_MCP_MAX_TEXT_BYTES`, `FILEVORA_MCP_MAX_UPLOAD_BYTES`, `FILEVORA_MCP_LIMITS_ON_REDIS_ERROR`.
- Diagnostic tools are stdio-only except `manifest_lookup` (D21); `ping` exists only in the legacy era (the 2026-07-28 revision removed it).
- `--authorize <module>` exports `authorize(input)` with the HTTP input shape (plus optional `policy`), not `authorize(operation, ctx)`, so one function serves both transports.
- The new diagnostic names `validate_list_query` and `descriptions_status` carry the old meanings; the prompt's "deprecate the old meaning" became a rename (D17).
- Annotations follow the MCP definitions strictly, so `set_visibility`, `describe_file`, and `reprocess_file` are `destructiveHint: true` and `retry_job` is `openWorldHint: true` (D10).
- `list_events.types` accepts both the 1.5.0 comma-separated string and an array.
- `get_delivery_url` checks the file and version before signing (no dead links) and refuses base URLs with credentials, a query, or a fragment.
- Unknown `filevora mcp` flags are rejected (they were ignored in 1.5.0).
- The HTTP Host default is an allowlist (loopback plus configured hostnames), `Origin: null` is refused, Fetch-Metadata is checked, compressed bodies are 415, and batches follow the revision (D15).
- The Redis rate limiter keeps one hash per principal instead of one key per window (D16).
- Shared fixes found by the reviews of this release: the SSRF address classes (D19), wider redaction patterns (D7), `expressMiddleware`/`fastifyPlugin` refusing an already-consumed body, `fastifyPlugin` replacing Fastify's body parsers in its own context, and `files.close()` waiting for in-flight URL imports.
- The manifest lists the shared output schemas `FileSummary`, `FileDetail`, and `Job` once under `catalog.mcp.schemas` and references them with `$ref` (`#/catalog/mcp/schemas/<name>`); servers send fully inlined schemas.

## Future work

- `subscriptions/listen` backed by the 1.3.0 event log.
- A pluggable limit store (a host-provided limiter instead of Redis).
- Elicitation-based confirmation for destructive tools under the 2026-07-28 request model.
- Per-tool scopes in OAuth `scope` strings.

## Maintainer decisions

Answered on 2026-12-14:

1. The SDK choice (D1): approved, `@modelcontextprotocol/server ^2.5.0` as an optional peer loaded lazily; `@modelcontextprotocol/client` v2 as a devDependency.
2. `upload_local_file` (D18): ship in 1.6.0, disabled by default, limits documented.
3. `tenantId`, `ownerId`, and `env` from the model (D5–D7, D17, D22): removed now, with no deprecation or development fallback; recorded as a one-time exception to the stability policy.
4. HTTP limits (D16): shared through Redis.
5. `llms.txt` ships in the npm package (D11), and the `mcpDataTools` promotion criteria (D20) are accepted.

## Consequences

- Agents get a real, scoped MCP server on both protocol eras; hosts mount it behind their own authentication.
- Users of the 1.5 tools that passed `tenantId` or `env` must reconfigure (`filevora mcp --tenant <id>`); the release notes, the migration guide, the `MCP_IDENTITY_REQUIRED` page, and the validation hint point there.
- Hosts that use MCP install `@modelcontextprotocol/server`; others pay nothing.
- HTTP MCP calls cost one or two extra Redis round trips; a Redis outage degrades limits, not availability, unless the host chooses `deny`.
- The manifest grows by `catalog.mcp`; the docs tables are generated, so they cannot drift from the catalog. `docs/agents/capabilities.json` went from 167 KB to 267 KB on disk; `catalog.mcp` is about 58 KB of compact JSON (what `manifest_lookup` and `filevora://manifest` send), most of it tool descriptions and input schemas that a model needs. It stays whole so the manifest remains the one offline source for tool schemas: shared output schemas are already listed once by `$ref`, and what repeats beyond that is under 2 KB. Agents read a section (`manifest_lookup { section: 'catalog.mcp.tools' }`, which the tool description recommends) rather than the whole file. `test/mcp-docs.test.ts` keeps `catalog.mcp` under a 68 KiB compact budget, so further growth is a deliberate decision.
- The data surface stays experimental until the D20 criteria hold; breaking changes to it remain possible in minors, recorded in the CHANGELOG.
