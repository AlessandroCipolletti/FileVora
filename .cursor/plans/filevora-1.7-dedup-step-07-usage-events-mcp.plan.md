---
name: "Filevora 1.7 Dedup — Step 07: Usage, events, telemetry, MCP"
overview: "Logical quota unchanged. Usage reports physical original bytes and dedupSavedBytes. Events and metrics record dedup without checksums. MCP find_duplicates."
todos:
  - id: usage
    content: "physicalOriginalBytes and dedupSavedBytes; quota still counts every file"
    status: completed
  - id: events
    content: "upload.completed and processing.completed include deduplicated true; no checksum in payloads"
    status: completed
  - id: telemetry
    content: "filevora.dedup.hits, filevora.dedup.saved_bytes, span outcome; no checksum attribute"
    status: completed
  - id: mcp
    content: "find_duplicates read tool; import and text honor dedup; no instant-upload tool"
    status: completed
isProject: true
---

# Step 07 — Usage, events, telemetry, MCP

## Usage

`packages/filevora/src/server/usage.ts` and `UsageReport` in `packages/filevora/src/types/index.ts`.

Keep `quota.usedBytes` as the logical sum of originals (each shared file counts its full `bytes`). Do not change enforcement.

Add to `storage`:

- `physicalOriginalBytes`: sum of `filevora_contents.bytes` for contents referenced by the counted files, plus `bytes` of counted files whose `content_id` is null. Each content counted once.
- `dedupSavedBytes`: logical original bytes minus `physicalOriginalBytes`, floored at 0.

`schemaVersion` stays `1` (additive fields). Redis usage cache key must change or include these fields so a stale 1.6 payload is not served; bump the cache key prefix suffix (`filevora:usage:` variant) the same way a previous additive usage field did, or document the TTL expiry (max 30s). Prefer a new cache prefix `filevora:usage:v2:` so mixed processes cannot read the old shape.

Invalidate cache on the same mutations as today, including share and collapse.

Tests in `dedup-usage.test.ts`: two shared files count `2 * bytes` toward quota and `bytes` toward physical, `dedupSavedBytes === bytes`. `mode=off` duplicate objects: physical equals logical, saved is 0.

## Events

`upload.completed` and `processing.completed` for a shared or returned file include `deduplicated: true`. Plain stores omit the field or set it false; omit it so old fixtures stay stable.

Do not put `checksum`, object keys, or another owner's file id into `filevora_events.payload_json`. `duplicateOf` is not an event field.

Grep event writers and webhook payload builders. Webhook body may include the additive `deduplicated` flag if it shares the event payload. Do not bump `schemaVersion` of webhooks if the schema is `additionalProperties` tolerant; if the JSON schema rejects unknown fields, add the optional property in `schemas/webhook-body.schema.json`.

Job behavior stays as step 03: reused work is a succeeded job with `reason: deduplicated`, or no job when `return-existing` creates nothing. Document the choice in a one-line comment at the insert site.

Progress: a file created already `ready` must make the processing SSE/poll complete without waiting. Add a test if the progress helper treats `ready` as terminal (it should already).

## Telemetry

`packages/filevora/src/telemetry/catalog.ts`:

- Counter `filevora.dedup.hits` with attributes `mode`, `scope`, `outcome` (`shared`, `returned-existing`, `stored`, `instant`).
- Counter `filevora.dedup.saved_bytes` (the bytes not written for that hit).
- Span attribute `filevora.dedup.outcome` on the complete span.

No checksum, filename, or object key on spans or metrics. Grep new dedup code for `checksum` passed into `tel.span` / attributes and remove it. Follow ADR 0037 redaction.

Tests: a share increments the hit counter and does not record the checksum string in the captured span attributes (use the existing telemetry test double).

## MCP

`packages/filevora/src/mcp/catalog.ts` is the source of the tool list. Add a read tool `find_duplicates` that calls `files.findDuplicates`. Scope `read`, operation `file.read`. Description states it returns only files this principal can read, and that it is not an upload.

`import_from_url` and `create_text_file` already call the service. Confirm they pass through `onDuplicate` only if the catalog input already allows extra fields; do **not** add a model-controlled `onDuplicate` unless the tool input schema is explicit and the server config/policy still wins. Default is enough: they respect `dedup.mode` and `policy.dedup`.

Do not add a hash-only or instant-upload tool. Do not add `duplicate_report` (admin) unless it is clearly `dedup.report` and off by default; the prompt asks only for `find_duplicates`.

Regenerate MCP docs only if a test compares the catalog to `docs/mcp.md`. That test is `packages/filevora/test/mcp-docs.test.ts`. Run `pnpm manifest` if the catalog is generated into the manifest. Step 08 owns the capability flag; this step should not leave `pnpm manifest:check` failing. If the catalog change dirties generated files, run `pnpm manifest` and include those generated outputs.

## Tests

- Usage numbers as above, including trash: a trashed shared file still counts logically and still holds the physical content.
- Event rows for a shared upload contain `deduplicated: true` and do not contain the checksum hex.
- Telemetry attributes as above.
- MCP tool list contains `find_duplicates` and does not contain an instant-upload tool. A call returns only readable duplicates.

## Done when

- Quota math is unchanged aside from the new report fields.
- No checksum in events or telemetry.
- MCP read tool works and instant upload stays off MCP.
