---
name: "Filevora 1.7 Dedup — Step 06: Backfill, scan, and doctor"
overview: "CLI dedup scan (read-only) and backfill (register existing keys, collapse only with an explicit flag). Doctor reports dedup settings and refcount integrity."
todos:
  - id: scan
    content: "filevora dedup scan reports groups and savings and writes nothing"
    status: completed
  - id: backfill
    content: "backfill registers contents on existing keys; --collapse verifies, repoints, deletes redundant objects"
    status: completed
  - id: doctor
    content: "doctor prints mode, scope, flags, content_id coverage, and refcount/orphan checks"
    status: completed
  - id: cli-schema
    content: "schemas/cli-output.schema.json and a CLI test"
    status: completed
isProject: true
---

# Step 06 — Scan, backfill, doctor

## Scan

`filevora dedup scan [--tenant <id>] [--json]` in `packages/filevora/src/cli/main.ts`.

Read-only. Group non-tombstone files with a non-null checksum by `(tenant_id, checksum, bytes, detected_mime)` having count ≥ 2. Print file count, logical bytes, and potential savings (logical minus one copy per group). `--tenant` limits to one tenant. No inserts, updates, or deletes. JSON matches `schemas/cli-output.schema.json` (add a branch the same way other commands did).

## Backfill

`filevora dedup backfill [--tenant] [--dry-run] [--collapse]`.

Batched (a few hundred files per transaction), ordered by `(tenant_id, id)`, resumable: a file that already has `content_id` is skipped. Safe to rerun.

Without `--collapse`:

- For each file with a checksum, size, detected MIME, and `original_object_key` and `content_id` null: ensure one `filevora_contents` row for `(tenant, checksum, bytes)` whose `storage_key` is **that file's existing key** when no row exists yet. Do not copy or move the object.
- Set `content_id` and `ref_count` only for files that already point at that same key (the canonical file). Duplicate files that have **different** keys stay `content_id` null until `--collapse`. This respects the unique `(tenant, checksum, bytes)` constraint.
- Text files: content with null `storage_key`, checksum of the stored text.
- `--dry-run` prints the same plan and writes nothing. Default run (no dry-run, no collapse) still only registers; it does not delete.

With `--collapse` (implies a real run; `--dry-run --collapse` prints the plan and deletes nothing):

- Pick the canonical content (oldest file that already has the content row, or the oldest file in the group).
- Read the kept object and require its SHA-256 to equal the content checksum. On mismatch, skip the group and report an error line. Do not delete anything in that group.
- Repoint duplicate files: `content_id`, `original_object_key` = canonical key, `ref_count` incremented.
- Repoint version rows when `(name, recipe_id, recipe_version)` matches a canonical version: set `storage_key` to the canonical version key. Register `filevora_content_versions` if missing, still pointing at the **existing** canonical key (do not move it under `/c/`).
- Delete the redundant original and the version keys that were repointed, only after the DB transaction commits, using the step 02 delete helpers. File-exclusive keys only.
- Idempotent: a second collapse finds nothing left to do.

Print a summary before destructive work: groups, objects that would be deleted, bytes. `--collapse` without a prior dry-run still prints that summary to stdout and then performs the work (the CLI flag is the explicit confirmation). Do not prompt interactively (agents cannot answer prompts).

## Doctor

`runDoctor` (`packages/filevora/src/diagnostics/doctor.ts`) adds a dedup section:

- mode, scope, instantUpload, discloseToUploader, reuseDescriptions.
- Share of non-tombstone files with `content_id` set (`contentIdCoverage`: 0–1).
- Sampled refcount check (default 20 contents): `ref_count` equals the number of non-tombstone files with that `content_id`.
- `--deep`: check every content.
- Orphan: a content with `ref_count=0` and `purge_state=active`, or a content prefix object is out of scope for the cheap check. Flag `ref_count` mismatch and `purge_state=pending` older than the process can know; at least flag `ref_count` that disagrees with the file table, and a content row whose `storage_key` is non-null while `ref_count=0` and `purge_state=active`.
- Fail the check (`ok: false`) on a mismatch. Do not print checksums in the doctor JSON if the existing doctor redaction would strip them; file ids of mismatched contents are enough.

## Tests

`packages/filevora/test/dedup-backfill.test.ts`:

- Scan does not change row counts or keys.
- Backfill sets `content_id` on the canonical file and leaves the object key unchanged.
- `--collapse` keeps one verified copy, repoints the others, deletes the extra object, and a second run is a no-op.
- A tampered canonical object (wrong bytes) is skipped.
- `--dry-run` writes nothing.

`packages/filevora/test/dedup-doctor.test.ts`:

- Doctor reports the configured mode.
- A content whose `ref_count` was manually corrupted fails the check.
- A zero-ref `active` content fails the check.

## Docs stubs

Step 08 writes the full CLI page. This step must still add the commands to `docs/reference/cli.md` and the JSON schema if a doc-honesty test already fails without them. If those tests are only in step 08, land the schema here anyway so the CLI output is validated.

## Done when

- Scan is read-only, collapse verifies checksums, reruns are safe.
- Doctor catches a bad refcount.
- No interactive prompt.
