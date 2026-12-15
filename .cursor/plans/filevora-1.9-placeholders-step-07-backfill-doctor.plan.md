# Step 07 — Backfill, reprocess, doctor (1.9.0)

## CLI

`filevora placeholders backfill [--tenant] [--kind image,video] [--dry-run] [--limit] [--json]`

- Job-backed chunks (1.3 jobs) or bulk reprocess driver; rate limit.
- Prefer **thumbnail WebP / poster** over original (record `source`); original fallback.
- Idempotent: skip rows with `placeholder_json` already set.

## SDK

- `reprocessFile(..., { placeholdersOnly: true })`
- Bulk reprocess param passthrough (1.8) for same flag.

## Doctor

- Count assets missing placeholders by kind; suggest backfill.

## Tests

- `placeholders-backfill.test.ts`: dry-run counts; reads thumbnail not original (mock storage); resume.

## Done when

- CLI in `commands.ts` + manifest; integration test with redis.