---
name: "Filevora 1.8 Bulk/ZIP — Step 04: Async bulk job"
overview: "BullMQ bulk worker, chunk cursor, resume, cancel, idempotency, getBulk API."
todos:
  - id: job-type
    content: "Register job type bulk in worker + filevora_jobs descriptor"
    status: pending
  - id: worker
    content: "Process chunks with cursor; idempotent per fileId; cancel at chunk boundary"
    status: pending
  - id: idempotency
    content: "idempotencyKey storage and IDEMPOTENCY_CONFLICT"
    status: pending
  - id: api
    content: "files.getBulk(bulkId, ctx); auto async when over maxSyncItems"
    status: pending
  - id: tests
    content: "bulk-async.test.ts — progress, cancel, crash resume, idempotency"
    status: pending
isProject: true
---

# Step 04 — Async bulk job

Follow ADR 0035 patterns (`jobs/store.ts`, worker child).

## Job payload (safe descriptor)

`{ bulkId, tenantId, operation, fileIds[], cursor, params, principal snapshot }` — no secrets.

## Resume

Persist `cursor` on `filevora_bulk_runs` after each chunk. On worker restart, continue from cursor; skip fileIds already in `report_json.items` with `ok: true`.

## Cancel

`cancelJob` sets flag; worker checks between chunks → `cancelled` state with partial report.

## Mode auto

`bulk.maxSyncItems` threshold; optional time-budget watchdog switching to async mid-request (return job ref).

## Atomic async

Refuse `atomic: true` with async mode (`INVALID_CONFIG`).

## Tests

`bulk-async.test.ts` — prompt item 4; idempotency item 5; atomic item 6 for sync only.

## Done when

`GET /bulk/:id` ready at service layer (HTTP in step 08).