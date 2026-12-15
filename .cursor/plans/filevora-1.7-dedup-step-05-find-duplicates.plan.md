---
name: "Filevora 1.7 Dedup — Step 05: Find duplicates"
overview: "findDuplicates, tenant duplicate report, and list checksum filter. Works with dedup.mode off. Routes ordered so /files/duplicates is not a file id."
todos:
  - id: sdk
    content: "files.findDuplicates, files.duplicateReport, list checksum filter"
    status: completed
  - id: http
    content: "GET /files/:fileId/duplicates, GET /files/duplicates, GET /files?checksum= plus route-order test"
    status: completed
  - id: auth
    content: "file.read per returned file; dedup.report for the tenant report"
    status: completed
isProject: true
---

# Step 05 — Finding duplicates

Works when `dedup.mode` is `off`. Uses stored `checksum` + `bytes` + `detected_mime` on `filevora_assets`. The `(tenant_id, checksum)` index from step 01 is the lookup path. Do not require `content_id`.

## SDK

`files.findDuplicates(fileId, ctx)`:

- Load the file with the same auth as `readFile` (`file.read`).
- Return other **live** files in the tenant with the same checksum, size, and detected MIME that `authorize` allows `file.read` on.
- Omit files the caller cannot read. Do not reveal their count.
- Stable order (created_at, id). No checksum of *other* tenants.

`files.list` / `parseListQuery` (`packages/filevora/src/server/list-query.ts`): additive `checksum` query. Exact 64-hex match, tenant-scoped, live files, existing list auth (`file.list`). Invalid checksum → 400 with the existing invalid-query style.

`files.duplicateReport(ctx, { ownerId?, limit?, cursor? })`:

- Groups of live files sharing checksum+bytes+mime, count ≥ 2.
- Each group: `checksum` is allowed here because the caller passed `dedup.report` (admin). Also `bytes`, `detectedMime`, `fileCount`, `logicalBytes`, `savedBytes` (`logicalBytes - bytes`), and the file ids the caller may read.
- Cursor pagination on `(checksum, bytes)`.
- `ownerId` narrows to that owner's files inside the tenant.
- Potential savings are logical minus one kept copy per group.

## HTTP

- `GET /files/:fileId/duplicates` → `findDuplicates`. Operation `file.read`.
- `GET /files/duplicates` → `duplicateReport`. Register this **static** route before `/files/:fileId`. Extend the existing route-ordering test.
- `GET /files?checksum=` → list filter.

Authorize new operation `dedup.report` on `FileOperation`. Hosts that deny unknown operations will deny the report; document that in step 08. `findDuplicates` reuses `file.read` and checks each candidate.

## Tests

`packages/filevora/test/dedup-find.test.ts`:

- Two live duplicates and one trashed copy: find returns only the live other file.
- A file the caller cannot read is omitted.
- `checksum` filter returns the matching page and rejects a bad digest.
- Report pagination and `savedBytes`.
- `mode=off` still finds duplicates that share a checksum.
- Route test: `GET /files/duplicates` does not call the `:fileId` handler.

## Done when

- All three reads exist on the service and HTTP adapter.
- Express, Fastify, Hono, and Next adapters pick up the handler if they mount the shared router (do not fork routes per framework if they already delegate).
- Tests pass.
