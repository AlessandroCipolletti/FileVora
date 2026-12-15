---
name: "Filevora 1.8 Bulk/ZIP — Step 08: HTTP, client, CLI, MCP"
overview: "Routes, SDK exports, downloadArchive, useBulkOperation, CLI bulk/archive, MCP tools."
todos:
  - id: routes
    content: "route-table + http handler for bulk/*, archive, content/archive"
    status: completed
  - id: client
    content: "client.downloadArchive — anchor navigation, no full fetch"
    status: completed
  - id: react
    content: "useBulkOperation hook polling getBulk/job"
    status: completed
  - id: cli
    content: "filevora bulk … and filevora archive … + cli-output schema"
    status: completed
  - id: mcp
    content: "bulk_update_files, create_archive_url in catalog + tools"
    status: completed
  - id: route-order
    content: "Extend route ordering test for archive path vs :fileId"
    status: completed
isProject: true
---

# Step 08 — HTTP, client, CLI, MCP

## HTTP routes

Prefer explicit routes per prompt:

- `POST /files/bulk/trash` … `/bulk/reprocess` (or validated `POST /files/bulk/:operation` — record in ADR if chosen).
- `GET /bulk/:bulkId`
- `POST /files/archive`, `GET /archives/:archiveId`, `POST /archives/:archiveId/cancel`
- `GET /content/archive/:token` (auth: token)

Wire `authorize` / `authorizeMany` from handler options.

## Client (`filevora/client`)

`downloadArchive(selection, options)` → POST archive → programmatic `<a download href>` click.

## React (`filevora/react`)

`useBulkOperation(client)` — poll bulk status; no UI components.

## CLI

`filevora bulk <op> --tenant --ids|--filter --expected-count [--dry-run] [--json]`  
`filevora archive create` / `archive status`

## MCP

Catalog entries + implementations; caps enforced; no purge.

## Tests

MCP scope tests, client bundle test (no Node builtins), route table doc-honesty.

## Done when

OpenAPI generation picks up new routes (step 09 may regen docs).