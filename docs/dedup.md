# Content deduplication

Exact-byte reuse inside one tenant. When the same SHA-256, size, and sniffed MIME already exist, a new upload can share object storage and derived versions instead of storing and encoding again. Hosts can also list duplicates while dedup stays off.

Decision record: [ADR 0039](../adr/0039-content-dedup.md). Agent short form: [docs/agents/dedup.md](agents/dedup.md).

## Defaults

Unset options keep Filevora 1.6 behavior (every file gets its own objects).

| Option | Env | Default |
| --- | --- | --- |
| `dedup.mode` | `FILEVORA_DEDUP_MODE` | `off` (`off` \| `share` \| `return-existing`) |
| `dedup.scope` | `FILEVORA_DEDUP_SCOPE` | `owner` (`owner` \| `tenant`) |
| `dedup.instantUpload` | `FILEVORA_DEDUP_INSTANT_UPLOAD` | `false` |
| `dedup.discloseToUploader` | `FILEVORA_DEDUP_DISCLOSE` | `false` |
| `dedup.reuseDescriptions` | `FILEVORA_DEDUP_REUSE_DESCRIPTIONS` | `true` |

Resolution order: `policy.dedup` forces a mode (`off` \| `store` \| `share` \| `return-existing`). Else the request `onDuplicate`. Else `dedup.mode` (`off` means **`store`** — today's path). If the resolved mode is listed in `policy.dedupForbid`, the call fails with [`DEDUP_NOT_ALLOWED`](errors/DEDUP_NOT_ALLOWED.md) (403).

Pass `onDuplicate` on `createUpload`, `createDirectUpload`, `createFromUrl`, `createTextFile`, and the matching HTTP bodies (`POST /uploads`, direct upload, URL import, text create). The browser client accepts `onDuplicate` on upload options.

## Three behaviors

| Mode | What happens |
| --- | --- |
| **`store`** | No content row. Bytes and processing match pre-dedup Filevora. |
| **`share`** | A **new** file id with this owner's name, attrs, tags, visibility, favorites, preset, webhook, delivery salt, trash lifecycle, and events. `content_id` points at existing `filevora_contents`. Matching content versions (same recipe) are reused; processing runs only for missing versions. When nothing is missing, `processing_state` is `ready` immediately and a `filevora_jobs` row is written with `state=succeeded` and `descriptor_json.reason="deduplicated"` (no BullMQ job). The temp upload object is dropped. Quota still counts this file's full logical bytes. |
| **`return-existing`** | Return a **live** file (`deleted_at` and `trashed_at` null) the caller may read. Same owner always matches. Another owner matches only when `dedup.scope=tenant` **and** `authorize` allows `file.read` on that file; otherwise the call falls back to `share`. The pending upload row and its temp objects are removed. No second file row is created. |

When disclosure allows it, responses and uploads can include `deduplicated`, `dedupOutcome` (`shared` \| `returned-existing` \| `stored`), and `duplicateOf` (existing file id for `returned-existing`). Same-owner matches always disclose. Cross-owner matches disclose only when `dedup.discloseToUploader` is true **and** the caller may `file.read` the other file. Otherwise those fields are omitted — another owner's id, name, or metadata is never returned without `file.read`.

Suggested host copy when the client can show a choice: **"You already uploaded this file. Use the existing one?"** Wire `return-existing` or `share` from that decision; default safe path is `share` (new file metadata) unless the product explicitly reuses one row.

## Owner vs tenant scope

| `dedup.scope` | Lookup for `share` / `return-existing` |
| --- | --- |
| `owner` (default) | Same checksum, bytes, and detected MIME among **this principal's** live files. |
| `tenant` | Any live file in the tenant the caller may use for dedup (`return-existing` still requires `file.read` on the target). |

Never enable `scope=tenant` without an explicit product decision — it changes who can collide on shared bytes.

## Instant upload (owner-only)

When `dedup.instantUpload` is `true`, `createUpload` can skip bytes if a **live file of the same owner** already has the same checksum, byte size, and detected MIME. The client-declared MIME must equal the stored detected MIME. Trashed-only matches do not count. **Another owner never matches**, even with `scope=tenant`. Instant upload is not proof of possession across owners.

Wrong size with a known checksum fails [`CHECKSUM_MISMATCH`](errors/CHECKSUM_MISMATCH.md) and does not skip the upload. When instant upload is disabled, `createUpload` always creates a normal session. There is no MCP tool for instant upload.

The client helper `isDeduplicatedCreateUpload(upload)` is true when the create response is a terminal dedup hit (`deduplicated: true` with a `file` record).

## What is shared vs per-file

| Shared (via `filevora_contents` / `filevora_content_versions`) | Per file (`filevora_assets`) |
| --- | --- |
| Original bytes (except text — see below) | `fileId`, `owner_id`, name, attrs, tags, visibility, favorites |
| Derived versions for the same recipe (`recipe_id` + `recipe_version`, including transform ops and preset options) | `url_salt`, delivery tokens, trash columns, events |
| HLS packages under `{tenant}/c/{contentId}/hls/…` when the version is shared | Webhook registration, pins, processing state when work is still queued |

`filevora_asset_versions` remains the per-file delivery row. A shared row stores the content version's `storage_key` and a nullable `content_version_id`.

New shared objects live under `{tenantPath}/c/{contentId}/…` so `{tenantPath}/{fileId}_` prefix deletion cannot remove them. Existing files keep their keys until opt-in backfill.

## Text files

`createTextFile` stores SHA-256 of the UTF-8 bytes. Text participates in dedup like binary files. The text itself stays on each row's `text_content` column (not object storage). Sharing skips re-processing and can reuse descriptions. `storage_key` on that content row is null.

## Descriptions

When `dedup.reuseDescriptions` is `true` and the source description model **and** settings match the current config, description columns and the embedding row are copied onto the **new** file. The source is not mutated. When the model or settings differ, the description is regenerated. Descriptions that depend on filename or attrs are not reused.

## Reference-counted deletion and erasure

`filevora_contents.ref_count` counts live **and** trashed files (`deleted_at IS NULL`) with that `content_id`. Permanent delete, purge, trash expiry, retention, empty trash, and file-exclusive cleanup drop `{fileId}_` keys immediately. Content keys are removed only **after commit** when a locked re-check still shows `ref_count` 0.

Permanent delete releases **this file's** reference. Bytes remain while any file still references the content. `purge` and permanent delete can report `bytesFreed` and `contentStillReferenced: true` without naming other files. Shared content is not cross-tenant.

For legal erasure, every file that still references the bytes must be permanently removed (or use backfill collapse only after reviewing redundant objects). Soft trash alone does not erase shared originals while another live or trashed file still references them. See also [trash](trash.md).

## Copy-on-write

In-place overwrite of a shared object (`transform` with `replace: true`, or a processor path that would write an existing shared key) first copies bytes to `{tenantPath}/{fileId}_{version}.{ext}`, points only that file's version row at the private key, and clears `content_version_id`. The shared object stays for other files.

## Quota vs physical storage

Quota stays **logical**: each file counts its full original toward `quota.usedBytes`, including shared duplicates ([usage and quotas](usage-and-quotas.md)).

`GET /usage` also reports `storage.physicalOriginalBytes` (distinct content bytes plus originals with `content_id` null) and `storage.dedupSavedBytes` (`max(0, originalBytes − physicalOriginalBytes)`). Those fields are for dashboards only — enforcement never uses them.

## Trash, HLS, jobs, and events

- **Trash:** Trashed files still hold a `content_id` reference until purged. Restoring keeps shared bytes.
- **HLS (experimental):** Shared packages live under the content prefix; per-file HLS under `{fileId}_` is unchanged.
- **Jobs:** Reused variants write a succeeded job with `reason=deduplicated` instead of enqueueing BullMQ when all work already exists.
- **Events:** `upload.completed` and `processing.completed` include additive `deduplicated: true` for shared or returned files. Event `schemaVersion` is unchanged. Terminal SSE/poll when the file is already `ready`.

Checksums are not placed in telemetry attributes or stored event payloads.

## Finding duplicates (dedup off or on)

| Need | Call |
| --- | --- |
| Other files matching one file | `GET /files/:fileId/duplicates` · `files.findDuplicates(fileId, ctx)` · MCP `find_duplicates` (read) |
| Tenant duplicate groups | `GET /files/duplicates` · `files.duplicateReport(ctx, opts?)` — authorize `dedup.report` |
| List by checksum | `GET /files?checksum=<64-char SHA-256 hex>` · `list({ checksum })` |

`findDuplicates` returns only **other** live files with the same checksum, bytes, and detected MIME that the principal may `file.read`. The duplicate report groups live non-tombstone files with count ≥ 2; each group lists readable `fileIds` plus logical and potential saved bytes. `?checksum=` filters list to an exact checksum (64-character hex).

## Scan and backfill

Read-only inventory (writes nothing):

```bash
filevora dedup scan [--tenant <id>] [--json]
```

Opt-in registration of `filevora_contents` for legacy rows that already share a key:

```bash
filevora dedup backfill [--tenant <id>] [--dry-run] [--collapse] [--json]
```

Without `--collapse`, backfill points a content row at an existing original key and links matching files. `--collapse` verifies the kept object's SHA-256, repoints duplicates, and deletes redundant file-exclusive objects after commit — **only** after a reviewed `--dry-run`. `filevora doctor` reports dedup settings and samples `ref_count` integrity (`--deep` checks every content row).

`filevora migrate` creates `filevora_contents` and `filevora_content_versions` and nullable `content_id` columns. It does not backfill or move objects.

## Recommended host UI

1. Default upload uses config `dedup.mode` (stay `off` until the product opts in).
2. When the client supplies a checksum and instant upload is enabled, handle `isDeduplicatedCreateUpload` as an immediate success path.
3. Optional duplicate picker: `findDuplicates` or list `?checksum=` before upload; offer **"You already uploaded this file. Use the existing one?"** and map to `onDuplicate: 'return-existing'` or `'share'`.
4. Admin storage view: `GET /usage` `dedupSavedBytes` and `duplicateReport` for savings reporting.

## Out of scope

Cross-tenant dedup, perceptual or near-duplicate detection, dedup across different originals' versions, block/chunk dedup, hash-only reuse across owners without a readable file, physical quota enforcement, and rewriting existing keys during migrate.