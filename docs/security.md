# Security model

This is the design the code is required to follow. Items marked current are enforced by tests today.

Current:

- No default-open HTTP handler. `authenticate`, `authorize`, and `policy` are required.
- Managed credentials and cloud mode cannot be selected.
- Error payloads redact secret-like keys and credential patterns and omit stacks.
- Production SQLite metadata requires `FILEVORA_SINGLE_HOST_ACK=true`. Object bytes are S3.
- The browser entry is built without Node modules.
- Private assets are not served from a bare storage path. Downloads use an HMAC `/content` token or, on S3, a presigned URL. Public assets use `/public` and a missing asset card stays private. See [access-control.md](access-control.md).
- **Placeholders (1.9).** ThumbHash, BlurHash, and dominant-color metadata appear only on authorized file metadata surfaces (`get`, `list`, batch, search, progress, webhooks, and the event log). They are not attached to unauthenticated `/content` or `/public` delivery responses. MCP `get_file` / `list_files` expose colors and dimensions; hash strings are omitted from MCP projections ([ADR 0041](../adr/0041-image-video-placeholders.md)).

Tested in this repository:

- Sniffed bytes reject a declared PNG that is not a PNG.
- Object keys reject `..`. Delivery uses HMAC tokens or S3 presigned URLs. Presigned URLs in the emulator test did not contain the secret.
- FFmpeg is spawned with `shell: false` and an allowlisted recipe. Abort and timeout kill the process.
- Webhook HMAC verification rejects an old timestamp, and private or loopback targets are rejected when loopback is not allowed.
- The optional explainer receives a redacted report and cannot replace the error code.
- Content dedup never crosses tenants. Instant upload matches **same owner only** (never another principal), even when `dedup.scope=tenant`. Cross-owner `duplicateOf` and related fields require `file.read` and `dedup.discloseToUploader` (default `false`) — otherwise responses omit another owner's id. Checksums are not written to event payloads or dedup telemetry. See [docs/dedup.md](dedup.md).

## Content dedup and existence oracles

With `dedup.discloseToUploader=false` (default), cross-owner dedup hits do not return another file's id. `findDuplicates` and `GET /files/:fileId/duplicates` still reveal that **readable** sibling files exist for principals who already have `file.read` on those rows. `GET /files/duplicates` (`dedup.report`) is gated by `dedup.report` in `authorize` — treat it as an admin or operator surface. Listing with `?checksum=` returns only files the caller can list under normal list rules. With **instant upload** and a client-supplied checksum, a declared size that does not match the tenant's stored bytes for that digest returns `CHECKSUM_MISMATCH` — a tenant-scoped signal that matching bytes may already exist. Do not enable `dedup.scope=tenant` or `dedup.instantUpload` without an explicit product decision ([docs/agents/dedup.md](agents/dedup.md)).

## MCP server (experimental data tools)

The MCP server ([docs/mcp.md](mcp.md), decision record [ADR 0038](../adr/0038-mcp-server.md#security-model)) lets a language model call Filevora. The model is treated as untrusted input. Tested in `packages/filevora/test/mcp-*.test.ts`:

| Threat | Mitigation |
| --- | --- |
| The model chooses the tenant | No tool accepts `tenantId` (or `ownerId`, except the `get_usage` filter); identity comes from `filevora mcp --tenant` / `FILEVORA_MCP_TENANT` or the host `authenticate` callback. Data tools without identity answer `MCP_IDENTITY_REQUIRED`. |
| The model chooses the configuration | No tool accepts `env`; diagnostics read the server's own configuration and redact it; every result is scrubbed of the server's secret values. |
| Prompt injection through file names, tags, attrs, descriptions, event payloads, text bodies | Allowlisted, capped projections in `structuredContent`; control and bidi characters removed; fixed text summaries; an untrusted-content note in tool descriptions. Hosts should never auto-approve `write` or `delivery` tools. |
| Delivery links leaking | A separate `delivery` scope; TTL capped by `FILEVORA_MCP_MAX_URL_TTL_SECONDS` (default 900 s); the base URL comes from configuration, never from a request header; links never in events, logs, or telemetry. |
| SSRF through `import_from_url` | The `POST /files/from-url` checks on every hop; no tool accepts a webhook URL. |
| Runaway agent loops | Per-principal rate and concurrency limits (`RATE_LIMITED`), clamped page sizes, bounded waits. |
| Local file exfiltration (`upload_local_file`) | Off by default, stdio only, an explicit root, a confinement chain with post-open checks; hidden, key, credential, hard-linked, and non-regular files refused. The symlink race is narrowed, not closed ([details](mcp.md#local-uploads-upload_local_file)). |
| Destructive actions | Permanent delete, purge, empty trash, bulk operations, retention cleanup, events replay, webhook registration, URL revocation, and configuration changes are not MCP tools in any scope. |
| ZIP path traversal | Archive entry names are normalized and rejected when they escape the archive root (zip-slip). Hosts still should not unpack untrusted ZIPs with naive path join. |
| Data leaking through telemetry or logs | Spans and metrics never record arguments, results, URLs, paths, file names, request headers, or principal ids; the tenant id only under the `FILEVORA_OTEL_RECORD_TENANT` rules. stdout carries only MCP messages; stderr is scrubbed of the server's secret values. |
| Cross-site and DNS-rebinding requests to the HTTP endpoint | `Host` allowlist, `Origin` check, `POST` only, body cap, authentication before any tool runs. |

Networked MinIO, Postgres, and MySQL tests run when `FILEVORA_S3_ENDPOINT`, `FILEVORA_POSTGRES_URL`, or `FILEVORA_MYSQL_URL` is set, and they skip with a reason when it is unset. AWS S3 and Cloudflare R2 are not certified. The package is published on npm as `filevora`. Publishing is a maintainer action.
