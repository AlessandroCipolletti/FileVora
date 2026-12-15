# Content deduplication

Reuse identical bytes inside one tenant. Full guide: [docs/dedup.md](../dedup.md). ADR: [0039](../../adr/0039-content-dedup.md).

## Pick the right mode

| Host need | `dedup.mode` / `onDuplicate` |
| --- | --- |
| 1.6 behavior (always store separately) | `off` or omit (resolves to `store`) |
| New file row, shared storage and variants | `share` |
| Reuse an existing readable file, no second row | `return-existing` |
| Per-upload override | `onDuplicate` on create paths; `policy.dedup` wins over both |

Run `filevora migrate` before enabling sharing — tables `filevora_contents` and `filevora_content_versions` must exist.

## Defaults (safe)

- `FILEVORA_DEDUP_MODE` / `dedup.mode` = **`off`** until the product opts in.
- `dedup.scope` = **`owner`**. `tenant` widens collision to the whole tenant.
- `dedup.instantUpload` = **`false`**. Owner-only even when enabled.
- `dedup.discloseToUploader` = **`false`** — cross-owner `duplicateOf` needs `file.read` and this flag.
- `dedup.reuseDescriptions` = **`true`** when model and settings match.

Quota stays logical (each file counts full bytes). Use `GET /usage` `storage.physicalOriginalBytes` / `dedupSavedBytes` for dashboards only.

## Routes and SDK

| Need | Call |
| --- | --- |
| Upload policy override | `ctx.policy().dedup` / `dedupForbid` on upload |
| Per-request mode | `onDuplicate` on `createUpload`, `createDirectUpload`, `createFromUrl`, `createTextFile` |
| Instant skip (owner, config on) | `createUpload` + client `isDeduplicatedCreateUpload` |
| Match siblings of one file | `GET /files/:fileId/duplicates` · `findDuplicates` · MCP `find_duplicates` (`file.read`) |
| Tenant report | `GET /files/duplicates` · `duplicateReport` — authorize **`dedup.report`** |
| List by hash | `GET /files?checksum=` · `list({ checksum })` |
| Inventory / backfill | `filevora dedup scan` · `filevora dedup backfill` (`--dry-run` before `--collapse`) |

Forbidden resolved mode → [`DEDUP_NOT_ALLOWED`](../errors/DEDUP_NOT_ALLOWED.md) (403).

## Stop conditions (agents)

- Never set `dedup.scope=tenant` or `dedup.instantUpload=true` without the user's **explicit** decision.
- Never run `filevora dedup backfill --collapse` without a reviewed `--dry-run` first.

## Behavior agents must not miss

- `share` creates a new `fileId`; `return-existing` does not (when a readable live match exists).
- Instant upload never matches another owner; wrong size + known hash is `CHECKSUM_MISMATCH`, not instant success.
- Trashed-only duplicates do not match instant upload or live duplicate APIs.
- Permanent erasure of shared bytes requires dropping every referencing file (or collapse after dry run); see [trash.md](trash.md) and [dedup.md](../dedup.md#reference-counted-deletion-and-erasure).
- Events: `upload.completed` / `processing.completed` add `deduplicated: true`; jobs can show `reason=deduplicated`. No checksum in event payloads.
- Text files dedup on UTF-8 hash; `text_content` is duplicated per row, not shared in S3.

## Common mistakes

1. Enabling `tenant` scope for convenience without a privacy review.
2. Treating `dedupSavedBytes` as quota freed — enforcement still counts every logical original.
3. Expecting `return-existing` across owners without `file.read` and `scope=tenant` (falls back to `share`).
4. Running `backfill --collapse` on production without `--dry-run`.
5. Using soft trash alone to erase shared content while another file still references it.