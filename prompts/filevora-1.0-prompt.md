# Task: prepare Filevora for 1.0.0

You are working in the Filevora repository (`https://github.com/AlessandroCipolletti/Filevora`). Filevora is a headless TypeScript SDK for the file lifecycle: resumable upload, S3 storage, BullMQ processing (image, video, audio, PDF), signed delivery, descriptions, and semantic search.

The library is functionally complete and well tested. Before 1.0.0, the public surface must be cleaned up. After 1.0.0, every change listed here would need a 2.0.0. So now is the only cheap moment to make them.

**Backward compatibility is explicitly NOT required.** The only known consumer is the maintainer's own product, Boostrad, and it will adapt to the new version. Do not add deprecated aliases, shims, or fallbacks for removed names. Remove and rename cleanly. Document every change in a migration guide (workstream 9) so Boostrad can follow it.

## Ground rules

- Read `AGENTS.md`, `llms.txt`, `docs/agents/capabilities.hand.json`, `packages/filevora/src/config/schema.ts`, `packages/filevora/src/config/load.ts`, `packages/filevora/src/http/route-table.ts`, and `scripts/generate-manifest.ts` before you change anything.
- Never publish. Never run `pnpm release`. Never read or write `.env.release.local`. Do not change the version in `package.json` to `1.0.0`. Prepare the `Unreleased` CHANGELOG section. The maintainer decides when and how to release; the suggestion is `1.0.0-beta.1` first.
- Edit `capabilities.hand.json`, never the generated manifests. Regenerate with `pnpm manifest`. Regenerate the schemas, OpenAPI, and reference docs through the existing generators.
- Do not touch the Boostrad production-usage fields (`productionUsage`, `productionVerified`, the README "In production" section). Leave the placeholders.
- Every rename must be complete. It must reach:
  - source and JSDoc
  - the client (`filevora/client`) and React hooks
  - the framework adapters
  - `filevora init` templates and `.env.example`
  - the examples and recipes
  - the CLI
  - the MCP server
  - the manifest and schemas, OpenAPI, and reference docs
  - the README, `llms.txt`, `llms-full.txt`, and the skill and its references
  - `docs/`, `docs/errors/`, and `AGENTS.md`
  - tests and test env vars, `docker-compose.test.yml`, `scripts/test-env.ts`, and the CI workflows

  After each workstream, grep the whole repository (excluding `node_modules` and `CHANGELOG.md` history) for the old names. Zero hits, except in the migration guide and the CHANGELOG.
- Record each decision in a new ADR, continuing the numbering. Supersede old ADRs explicitly rather than editing them.
- `pnpm run ci`, `pnpm test` (with `REDIS_URL`), `pnpm test:docker`, and `pnpm run recipes` must pass after every workstream. Make one commit per workstream, in the order below. Add a CHANGELOG entry per workstream, marked **Breaking** where it applies.
- Keep the documentation style: short declarative sentences, concrete names, no marketing.

## Workstream 1: Configuration and environment variables

Today the manifest lists 99 env vars with two prefixes: about 70 `FILES_*`, about 28 `FILEVORA_*`, plus `REDIS_URL`. Several are duplicates, and several are leftovers of architectures that no longer exist. The goal is one prefix, no duplicates, and no dead options.

**1.1 One prefix.** Every env var becomes `FILEVORA_*`. The only exception is `REDIS_URL`, a cross-library convention that stays as is. Rename each `FILES_X` that survives to `FILEVORA_X`. Where a shorter or clearer name is obviously better, use it, and list it in the migration guide.

**1.2 Remove the duplicates.** Keep one name for each concept:

| Remove | Keep |
| --- | --- |
| `FILES_SIGNING_SECRET` | `FILEVORA_SIGNING_SECRET` |
| `FILES_DEFAULT_VISIBILITY` | `FILEVORA_DEFAULT_VISIBILITY` |
| `FILES_REDIS_URL` | `REDIS_URL` |
| `FILES_POSTGRES_URL`, `FILES_SQLITE_PATH` | `FILEVORA_DATABASE_URL` (the URL scheme already selects the driver) |

Audit the whole list for other pairs and remove them the same way.

**1.3 Remove the dead options, from both the env schema and the `createFiles` options type.** Verify each one in the code before you remove it. If one still has a real use, keep it, rename it, and note why in the ADR.

- `FILES_PROVIDER` and the `provider` option (`embedded` / `distributed` / `managed` / `hybrid`). `managed` and `hybrid` only throw. If `embedded` vs `distributed` still drives real behavior (worker autospawn vs separate worker), express it with the processing options instead (see 1.4), not with a "provider" concept.
- `FILES_CLOUD_API_KEY`, `FILES_CLOUD_ENDPOINT`, `FILES_CLOUD_PROJECT_ID`, and any `cloud` config block.
- `FILES_STORAGE_DRIVER` and `storage.driver`. S3 is the only driver. `managed` only throws.
- `FILES_QUEUE_DRIVER` and `queue.driver`. BullMQ is the only driver.
- `FILES_QUEUE_POLL_INTERVAL_MS` and any other leftover of the filesystem queue (ADR 0021, superseded by ADR 0023).
- `FILES_STORAGE_ROOT`. It is still read as a fallback queue root in `queue/processing-queue.ts`. Find what that root is really used for (worker temp files? local state?) and move it to `FILEVORA_WORKER_TEMP_DIR` or remove it.
- `FILES_METADATA_DRIVER` and `metadata.driver`. The URL scheme decides.
- `metadata.mode` (only `stored` remains), and every `modes: ['stored']` annotation or "lite vs stored" branch left in the route table, the manifest, and the docs. ADR 0019 is superseded.
- The processing-mode values `inline` and `cloud`, if they no longer have an implementation.

  Keep only the modes that work:
  - `worker`: an autospawned child
  - `distributed`: a separate `filevora worker`
  - `sync`: tests and evaluation only

  Reconsider whether `FILEVORA_WORKER_AUTOSPAWN` is still needed once the modes are clean.
- The error code `FEATURE_NOT_AVAILABLE`, its doc page, and the `managedProviderRejected` capability, if nothing else uses them after the provider option is gone.
- Remove the AGENTS.md and README statements about `managed`/`hybrid` throwing. State instead that Filevora has no hosted provider.

**1.4 Make the shape coherent.** After the removals, review the `createFiles` options type as a whole. Group the options logically: `database`, `redis` or `queue`, `storage.s3`, `processing`, `upload`, `delivery`, `retention`, `descriptions`, `search`, `security`, `webhooks`. Then:

- Each env var maps 1:1 to one option path. Document the mapping in `docs/configuration.md`, generated if possible.
- Unknown env vars with the `FILEVORA_` prefix trigger a `doctor` warning naming the closest valid name. This catches typos and old names.
- Unknown keys in the options object fail with `INVALID_CONFIG` (strict Zod object).

**1.5 Tests:**
- Every env var in the manifest is read by the loader.
- Every option in the schema is documented.
- No `FILES_` name remains anywhere.
- An old `FILES_*` variable in the environment produces the doctor warning.

ADR: "Configuration surface for 1.0".

## Workstream 2: HTTP routes and naming

Today the HTTP API mixes `files` and `assets`, and `sessions` and `uploads`. The path parameters mix `:fileId` and `:assetId`, and the payload fields mix `assetId` and `fileId`. Choose **`file`** as the single public term. The SDK is `createFiles`, ids start with `file_`, and most routes are already under `/files`. Internal table names (`filevora_assets`, …) stay unchanged, because they are not public API.

**2.1 Routes.** Proposed target. Adjust it if you find a better consistent scheme, and explain why in the ADR.

| Current | Target |
| --- | --- |
| `POST /sessions` | `POST /uploads` |
| `GET /sessions/:sessionId` | `GET /uploads/:uploadId` |
| `PUT /sessions/:sessionId/parts/:partNumber` | `PUT /uploads/:uploadId/parts/:partNumber` |
| `POST /sessions/:sessionId/complete` | `POST /uploads/:uploadId/complete` |
| `POST /sessions/:sessionId/abort` | `POST /uploads/:uploadId/abort` (or `DELETE /uploads/:uploadId`; pick one and be consistent) |
| `POST /uploads/direct`, `POST /uploads/direct/:sessionId/complete` | `POST /uploads/direct`, `POST /uploads/direct/:uploadId/complete` |
| `GET /assets` (ids only, a weaker duplicate of `GET /files`) | removed. If an ids-only listing is useful, add a `fields=id` option to `GET /files` |
| `POST /assets/from-url` | `POST /files/from-url` |
| `POST /pdf/merge` | `POST /files/merge-pdf` (or another name under `/files`) |
| `GET /public/:assetId/:version` | `GET /public/:fileId/:version` |
| any `:assetId` parameter | `:fileId` |

Make sure that `/uploads/direct` and `/uploads/:uploadId` cannot collide. Upload ids carry a prefix that `direct` never matches, and the route table ordering is tested.

**2.2 Payload and SDK names.** Rename to the `file` vocabulary everywhere in the public surface:

- response bodies (`assetIds` → `fileIds`, and so on)
- progress events (`assetId` → `fileId`)
- webhook bodies
- download-ticket and delivery responses
- SDK method parameter names and TypeScript types
- client and React hook return values
- MCP tool names and arguments (`semantic_search_assets` → `semantic_search_files`, …)
- CLI output

Rename the upload "session" vocabulary in the public API to "upload" too: `createUploadSession` → `createUpload`, `UploadSession` → `Upload`, `getUploadSession`, and so on. Choose the final names deliberately: they are 1.0 API. Keep `Files`/`createFiles`/`FileRecord`, unless you find a stronger reason to rename them.

**2.3 Error codes.** Audit the error catalog for the same inconsistency:
- `ASSET_NOT_FOUND` → `FILE_NOT_FOUND`
- check whether `NOT_FOUND` and `ASSET_NOT_FOUND` should be one code
- align `UPLOAD_SESSION_EXPIRED` with the new upload vocabulary
- remove codes that nothing can throw any more

Regenerate `docs/errors/` and the error index. Error codes are public API after 1.0, so get them right now.

**2.4 Retention route.** `POST /retention/cleanup` is callable by any authenticated principal of a tenant. It deletes data. Make the route require an explicit admin capability: either a dedicated `authorize` operation that the docs tell hosts to gate, or a handler option that keeps the route off unless the host enables it. Default to off or deny. Document it in the access-control doc and the production checklist.

**2.5 Generated surfaces.** Regenerate the route table docs, OpenAPI, the manifest catalog, and the reference pages. The doc tests must prove that no old path or field name appears.

ADR: "Public naming and HTTP routes for 1.0".

## Workstream 3: Safe defaults

- **`transform.replace` currently defaults to `true`**: a transform overwrites existing versions unless told otherwise. Change the default to `false`, so a transform adds versions and keeps the old ones, and make replacement explicit. Update the docs, the skill, the presets, and the tests.
- Audit every other default for the same problem. A default must never destroy or expose data without an explicit choice. Check at least:
  - retention and cleanup defaults
  - `FILEVORA_KEEP_ORIGINAL` / `preserveOriginal`
  - default visibility (must stay `private`)
  - public files allowed (must stay off)
  - webhook loopback
  - the remote-URL private-address policy
  - EXIF strip
  - description defaults (must stay off; no content to Google without opt-in)

  List each default and its value in the stability doc (workstream 6).

## Workstream 4: Experimental features

Add a new status, `experimental`, to the capability manifest: update the schema, the generator, and `capabilities.schema.json`. An experimental feature is shipped and tested, but excluded from the semver stability promise.

- Mark **semantic search** experimental. Its `minScore` default (0.65) is documented as provisional and not calibrated on real files. Mark the related env vars, routes, SDK methods, and MCP tool experimental in the docs and in JSDoc (`@experimental`).
- Mark the **AI diagnostics explainer** (`FILEVORA_DIAGNOSTICS_AI_*`, `explainError`) experimental. If, on review, it is not worth keeping, remove it instead and say so in the ADR.
- Show experimental status in the README feature list, `llms.txt`, `llms-full.txt`, the skill, and the reference docs. Add a doc test: every experimental feature is labeled experimental in each of those places.

## Workstream 5: Versioned events and webhooks

- Add `schemaVersion: 1` to every progress event (SSE and JSON) and to every webhook body.
- Make sure each webhook carries:
  - a unique event id (for idempotent consumers)
  - the event type
  - a timestamp
  - the signature scheme in a documented header

  Add what is missing.
- Document the event and webhook contracts in `docs/reference/events.md` as public API. State what may change in a minor (new optional fields, new event types) and what may not.
- Expose a JSON schema for the progress event and the webhook body under `schemas/`, generated, and test real payloads against it.

## Workstream 6: Stability policy

Write `docs/stability.md` and an ADR that supersedes `adr/0015-support-policy.md`. That ADR is stale: it mentions "Verified locally on darwin, Node v26.5.0" and "M0". The policy must define:

- **The public API**, covered by semver:
  - the package exports and their TypeScript types
  - HTTP routes, methods, request and response shapes
  - error codes and HTTP statuses
  - progress event and webhook contracts
  - env var names and config options
  - CLI commands, flags, and `--json` output schemas
  - the manifest schema
  - the database schema as created by `filevora migrate`
- **What is not public:** internal modules, table internals beyond the migration contract, log text, experimental features.
- **Semver rules:** what is a patch, a minor, and a major.
- **The deprecation policy for 1.x:** a deprecated item keeps working for at least one minor release, `doctor` warns about it, and it is removed only in the next major.
- **Database migrations:** forward-only, additive in minors, and `filevora migrate` is safe to rerun.
- **Node support:** the current floor, and that raising it is a major.
- **The defaults table** from workstream 3.

Link `docs/stability.md` from the README (Maintenance section), `llms.txt`, `llms-full.txt`, the skill, and `AGENTS.md`. Update the README status line for 1.0, but leave it saying pre-1.0 until the maintainer releases. Prepare the text so only the status word changes.

## Workstream 7: Schema upgrade test

Add a test that proves a database created by the latest published 0.5.x release migrates cleanly to the current schema with no data loss, on SQLite, PostgreSQL, and MySQL (the latter two in the Docker/CI service jobs, skipped with a reason locally).

- **Fixture:** commit the 0.5.x schema as a fixture: the DDL plus a few seeded rows covering assets, versions, tags, favorites, and embeddings. Generate it once from the published package, and record how in the test file. Do not install an old package at test time.
- **Assertions:**
  - `filevora migrate` succeeds
  - every seeded row is still readable through the current SDK
  - rerunning `migrate` is a no-op
- **Ongoing check:** add the same check to `pnpm run ci` as a reminder for future releases. A schema change without an upgrade fixture update fails.

## Workstream 8: Stale documentation

- `docs/agents/install.md` says "`filevora@^0.5.0` after this release". Rewrite it without release-specific wording.
- `docs/verification.md` is a diary of 0.1.0 verification runs. Replace it with a current description of how the library is verified (CI jobs, recipes, upgrade test, doc tests), or move the history to the CHANGELOG and delete the file.
- Grep the docs for wording that refers to a specific past release, past milestones, or the local machine, and fix it.
- Make sure `AGENTS.md` reflects the new names, the stability policy, and the experimental status.

## Workstream 9: Migration guide

Write `docs/migrating-to-1.0.md`. It is the document Boostrad will follow, so it must be complete and mechanical:

- a table of old env var → new env var (or "removed: use X")
- a table of old config option → new option
- a table of old route → new route
- a table of old payload field / event field / SDK method / type → new name
- old error code → new error code
- changed defaults, with the one-line code change needed to keep the old behavior (for example, pass `replace: true`)
- removed features and options, and what to use instead
- the new experimental labels
- a short checklist: update env, update client calls, update webhook consumers, update error handling, run `filevora migrate`, run `filevora doctor`

Generate the tables from the actual rename maps used in the code changes, if practical, so they cannot drift. Link the guide from the README, `llms.txt`, and the CHANGELOG.

## Definition of done

- `pnpm run ci`, `pnpm test`, `pnpm test:docker`, and `pnpm run recipes` all pass.
- Zero occurrences of the removed or renamed names outside `docs/migrating-to-1.0.md` and the CHANGELOG. A test enforces this for env vars, routes, payload fields, and error codes.
- The manifest, schemas, OpenAPI, and reference docs are regenerated, and `manifest:check` passes.
- New ADRs exist for:
  - the configuration surface
  - public naming and routes
  - safe defaults
  - experimental status
  - versioned events
  - the stability policy, superseding ADR 0015
- `docs/stability.md` and `docs/migrating-to-1.0.md` exist and are linked from the README, `llms.txt`, `llms-full.txt`, and the skill.
- The CHANGELOG `Unreleased` section lists every breaking change, grouped by workstream.
- The package version is unchanged. Nothing is published.

End with a short report:
- what changed per workstream
- every decision where you deviated from this prompt, and why
- the final counts: env vars, routes, error codes, public exports
- anything you found that should be decided by the maintainer before 1.0
