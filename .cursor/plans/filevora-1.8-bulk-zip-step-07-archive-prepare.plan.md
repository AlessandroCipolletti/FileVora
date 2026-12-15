---
name: "Filevora 1.8 Bulk/ZIP — Step 07: Archive prepare mode"
overview: "Job builds ZIP to temp S3 key; presigned download; TTL cleanup; cancel."
todos:
  - id: job
    content: "archive job type in worker — stream zip to S3 multipart upload"
    status: pending
  - id: api
    content: "getArchive, cancelArchive; archive.prepared event placeholder"
    status: pending
  - id: cleanup
    content: "Retention sweep deletes expired prepared objects + rows"
    status: pending
  - id: tests
    content: "archive-prepare.test.ts — job, presign, expiry, cancel"
    status: pending
isProject: true
---

# Step 07 — Archive prepare mode

## Flow

`createArchive({ mode: 'prepare' })` → enqueue job → worker writes to `{tenantPath}/archives/{archiveId}.zip` (or dedicated prefix) → status `ready` + presigned GET URL.

## Quota

Prepared bytes excluded from tenant quota (document); optional `usage.preparedArchiveBytes` if easy in step 09.

## Cleanup

Hook existing retention/cleanup loop: delete objects when `expires_at` passed.

## Tests

Prompt item 21.

## Done when

Prepare + stream modes coexist; prepare URL distinct from `/content/archive/:token`.