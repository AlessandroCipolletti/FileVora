---
name: "Filevora 1.7 Dedup — Step 03: Share and return-existing"
overview: "Config, policy, and onDuplicate share/return-existing on createUpload, direct upload, URL import, and text files. Reuse content versions and queue only missing ones."
todos:
  - id: config
    content: "Zod, env, UploadPolicy.dedup / dedupForbid, defaults off"
    status: completed
  - id: complete-paths
    content: "After checksum verification, share or return-existing; drop temp bytes"
    status: completed
  - id: worker
    content: "When content_id is set, write new versions under the content prefix and register content versions"
    status: completed
  - id: tests
    content: "dedup-share, dedup-return-existing, identity mismatch, mode off regression"
    status: completed
isProject: true
---

# Step 03 — `share` and `return-existing`

Depends on steps 01 and 02. Instant upload is step 04. Do not add find-duplicates routes, backfill, usage fields, or MCP tools here.

## Config

`packages/filevora/src/config/schema.ts` and `load.ts`, mirroring `trash`:

- `dedup.mode`: `off` | `share` | `return-existing`, default `off`. Env `FILEVORA_DEDUP_MODE`.
- `dedup.scope`: `owner` | `tenant`, default `owner`. Env `FILEVORA_DEDUP_SCOPE`.
- `dedup.instantUpload`: boolean, default false. Env `FILEVORA_DEDUP_INSTANT_UPLOAD`. (Read it now; behavior lands in step 04.)
- `dedup.discloseToUploader`: boolean, default false. Env `FILEVORA_DEDUP_DISCLOSE`.
- `dedup.reuseDescriptions`: boolean, default true. Env `FILEVORA_DEDUP_REUSE_DESCRIPTIONS`.

`UploadPolicy` (`packages/filevora/src/types/index.ts`):

- `dedup?: 'off' | 'store' | 'share' | 'return-existing'` forces the mode.
- `dedupForbid?: Array<'store' | 'share' | 'return-existing'>`.

Resolved mode: policy force, else request `onDuplicate`, else config (`off` → `store`). If the resolved mode is in `dedupForbid`, throw `DEDUP_NOT_ALLOWED` (add to `packages/filevora/src/errors/catalog.ts`, 403, retryable false). Document the error page later (step 08); the catalog entry must exist now so tests can assert the code.

Add `onDuplicate?: 'store' | 'share' | 'return-existing'` to the input types of `createUpload`, `createDirectUpload`, `createFromUrl`, and `createTextFile`.

Completion result (and the file-returning methods) may include:

- `deduplicated?: boolean`
- `dedupOutcome?: 'shared' | 'returned-existing' | 'stored'`
- `duplicateOf?: string`

Disclosure: same owner always includes these when the outcome is not a plain store. Another owner: include them only when `discloseToUploader` is true and `authorize` allows `file.read` on that file. Otherwise omit all three. `duplicateOf` only when that read is allowed.

Do not put `contentId` on `FileRecord`.

## When a duplicate is detected

Identity is checksum + byte size + detected MIME, same tenant. Lookup `filevora_contents` on `(tenant_id, checksum, bytes)` and require `detected_mime` equality. MIME mismatch → treat as `store` (own objects, `content_id` null).

Client-declared checksum that disagrees with the computed digest still throws `CHECKSUM_MISMATCH` before any dedup decision.

Scope `owner`: a content is reusable when at least one non-deleted file of **this owner** references it, or the content row exists and was created for this owner. With `scope=tenant`, any non-deleted file in the tenant is enough. Contents are still never read across tenants.

`store` or `mode=off`: unchanged. No content row. Keys stay `assetObjectKey`.

### `share`

After the original bytes are verified (direct complete, `finishRemote`, `assembleUpload`):

1. Assert quota for the new file's logical bytes (existing `assertQuota`). Dedup does not reduce the count.
2. In a transaction, insert the content or lock the existing row (`attachContent` from step 02). Unique constraint + retry: two parallel uploads end with one content row and `ref_count=2`.
3. First writer: copy the temp object to `contentObjectKey(..., 'original', ext)`, set `storage_key`, delete the temp key after the DB commit. `original_object_key` on the file becomes the content key.
4. Loser: delete the temp object, point `original_object_key` at the winner's `storage_key`, do not write a second object.
5. Copy ready `filevora_content_versions` for this file's recipe onto `filevora_asset_versions` (same `storage_key`, set `content_version_id`). Probe fields (width, height, duration) come from those rows.
6. If every requested version already exists, set the file `ready` and insert `filevora_jobs` `state=succeeded`, `descriptor_json` `{"reason":"deduplicated"}`. Do not enqueue BullMQ.
7. If some versions are missing, enqueue the normal preset/recipe job. The worker must see `content_id` and write missing versions with `contentObjectKey` / `contentHlsPackagePrefix`, then insert `filevora_content_versions` and the file's version row. A unique conflict means another worker wrote it; point this file at that row.
8. Emit the usual `upload.completed`. Emit `processing.completed` when the file is already ready. Payload field `deduplicated: true` is step 07; leave a single helper so step 07 can add the flag without a second pass through every call site if that is cheap. If touching events now is messy, step 07 owns the flag. Progress must already show `ready` when nothing was queued (the SSE reads processing state).

Per-file data is never copied as shared mutable state: name, owner, attrs, manual tags, favorites, visibility, library-hidden, webhook target, trash, url salt, delivery tokens, events. Do copy reused description columns and embedding only when `reuseDescriptions` is true and the source `description_model` plus the current description settings match. Read `packages/filevora/src/descriptions/run.ts` first. If the prompt text depends on filename or attrs, skip reuse and leave a code comment plus a test that descriptions are regenerated.

New file keeps its own id.

### `return-existing`

Find a live file (not trashed, not tombstoned) with this content that the caller may read. Same owner: return it. Other owner: only if `scope=tenant` and `authorize(file.read)` passes; else run `share`. Delete the pending file row created for this upload and its temp objects. Response is the existing file, `dedupOutcome: 'returned-existing'`, `duplicateOf` set when disclosure allows. Quota is not increased.

### Text

`createTextFile`: `checksum = sha256(utf8Bytes)`. Same three behaviors. Content `storage_key` is null. Each file still stores `text_content`. No S3 object to drop. Skipping processing and reusing a matching description still apply.

## Worker

`packages/filevora/src/worker/run.ts`, `presets/publish.ts`, `processors/image.ts`, `processors/ffmpeg.ts`, `processors/media-library.ts`, `hls/publish.ts`.

If the file has `content_id`, new version keys go through `contentObjectKey` / `contentHlsPackagePrefix`. Register `filevora_content_versions` in the same write as the file version row. If the file has no `content_id`, keep today's `assetObjectKey` / `hlsPackagePrefix`.

Delivery signing: confirm `Content-Disposition` uses the requested filename, not S3 object metadata. If object metadata stores the original filename, stop writing that metadata on shared keys and set the header at sign time. Tokens stay per file.

## Tests

- `dedup-share.test.ts`: mode off stores a second object and processes (regression on keys). `share` of identical bytes creates a new file, no second object, no BullMQ job, `ready` at once, version bytes match. A different preset reuses existing versions and processes only the missing ones.
- `dedup-return-existing.test.ts`: same owner returns the existing id. Other owner falls back to share. Tenant scope plus `authorize` file.read returns the existing file. Tenant scope without read falls back to share and, with disclose false, omits `deduplicated` and `duplicateOf`.
- Identity: same checksum, different size or MIME, is not a match (insert the odd row; do not rely on a real hash collision).
- Two tenants, identical bytes, share nothing.
- Parallel identical uploads: one content, `ref_count` equals the file count. SQLite, Postgres, MySQL under the same harness rules as step 02.
- Descriptions: reused when the model matches; a second file with `reuseDescriptions: false` does not copy them. Model-mismatch regeneration can be a focused unit if a full Gemini call is not available; do not call the network.

## Done when

- All four create paths honor the resolved mode.
- `mode=off` does not write content rows.
- Tests above pass.
- `DEDUP_NOT_ALLOWED` is in the error catalog.
