---
name: "Filevora 1.8 Bulk/ZIP — Step 06: Archive mint + stream"
overview: "createArchive, HMAC token, GET /content/archive/:token handler, S3 pipe, revalidation, limits."
todos:
  - id: mint
    content: "createArchive — selection, version pick, skipped list, store row, sign token"
    status: pending
  - id: stream
    content: "openArchiveStream — revalidate, recompute length, zip pipe from S3"
    status: pending
  - id: limits
    content: "maxFiles, maxBytes, concurrent per tenant (Redis)"
    status: pending
  - id: manifest
    content: "manifest.json last entry in ZIP"
    status: pending
  - id: tests
    content: "archive-stream.test.ts — CRC, disconnect abort, revalidation, tokens"
    status: pending
isProject: true
---

# Step 06 — Archive mint + stream

## Mint (`files.createArchive`)

- Same selection as bulk.
- Resolve version per file (`_original`, named, map); skip HLS; text → `.txt`.
- `archive.create` authorize; per-file read/delivery check + `authorizeMany`.
- Return `ArchiveGrant`: url, expiresAt, archiveId, fileCount, totalBytes, skipped.

## Token

Reuse signing secret rotation model from content delivery; payload references `archiveId` only.

## Stream route

Register in router before `/content/:token`. Headers per prompt. `last_accessed_at` debounce per file once per archive.

## Revalidation

At stream start: reload file rows; drop inaccessible; recompute ZIP length; if changed from mint-time total, update manifest skipped section.

## Memory test

`archive-stream.test.ts` — RSS bound on large synthetic stream (prompt 14).

## Done when

End-to-end mint + stream in tests with MinIO; no prepare mode yet.