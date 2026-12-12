---
name: "Filevora 1.1.0 — Trash and restore"
overview: "Add reversible per-tenant trash (soft delete, restore, purge, empty trash) as an additive 1.1.0 minor. Default DELETE stays permanent unless trash.enabled=true. Unify retention grace with trash. Document for coding agents."
todos:
  - id: step-01
    content: "ADR 0033 + trash config (schema, env, defaults, types)"
    status: completed
  - id: step-02
    content: "Additive migration, indexes, schema-drift, 1.0→1.1 upgrade fixture (grace→trash)"
    status: completed
  - id: step-03
    content: "Live-file predicate, purgeFile refactor, trash/restore/purge/emptyTrash/batch service APIs"
    status: completed
  - id: step-04
    content: "Retention unification + automatic expired-trash purge in cleanup loop"
    status: completed
  - id: step-05
    content: "Delivery revocation, job cancel/skip on trash, restore re-queue"
    status: completed
  - id: step-06
    content: "HTTP routes, authorize ops, SDK surface, client/react if applicable"
    status: completed
  - id: step-07
    content: "Webhooks, audit, CLI, doctor, MCP (no purge tools)"
    status: completed
  - id: step-08
    content: "Docs, skill, manifest/capabilities, OpenAPI, error pages"
    status: completed
  - id: step-09
    content: "Full trash test suite (compat, restore, delivery, concurrency, DBs)"
    status: completed
  - id: step-10
    content: "CHANGELOG Unreleased for 1.1.0"
    status: completed
isProject: true
---

# Filevora 1.1.0 — Trash and restore (master plan)

**Source prompt:** `/Users/cippo/Downloads/filevora-feature-trash-prompt.md`  
**Target version:** `1.1.0` (current package `1.0.1`)  
**Stability:** Additive minor only — see `docs/stability.md` / ADR 0032.

## Goal

Reversible deletion: live → trashed → restored | purged. Protects users from accidental deletes. Permanent delete remains available for legal erasure.

## Compatibility (non-negotiable)

| Behavior | Rule |
| --- | --- |
| `DELETE /files/:fileId` / `files.delete()` default | **Still permanent** when `trash.enabled=false` (default) |
| `trash.enabled=true` | Same DELETE soft-trashes instead |
| Explicit trash APIs | Always work regardless of flag |
| Permanent path | `?permanent=true`, `{ permanent: true }`, purge, empty trash |
| `schemaVersion` | Unchanged (`1`) |
| 2.0 note | ADR records flipping `trash.enabled` default to `true` as a candidate |

## Data model (additive)

On `filevora_assets` / `files` view for all three DBs:

| Column | Meaning |
| --- | --- |
| `trashed_at` | non-null ⇒ in trash |
| `purge_after` | earliest auto-purge time |
| `trash_reason` | `'user'` \| `'retention'` |
| `trashed_by` | actor id; null for retention |

- Indexes: `(tenant_id, trashed_at)`, `(purge_after)`.
- Live file: `deleted_at IS NULL AND trashed_at IS NULL`.
- Tombstone (permanent): `deleted_at` set; trashed rows keep `deleted_at IS NULL`.
- Migrate old grace rows (`deleted_at` + `grace_until`, bytes present) → trash `reason=retention`, `purge_after=grace_until`, clear `deleted_at`. Idempotent.

## Core behavior (must be coded + tested + documented)

1. **Invisible by default** — central live-file helper; audit every get/list/search/quota/delivery/mutation query.
2. **Delivery stops** — rotate URL salt, invalidate delivery cache; no new links while trashed. Document S3 presigned TTL caveat. Restore uses fresh salt (old links stay dead).
3. **Processing** — cancel/skip jobs while trashed; restore re-queues if interrupted.
4. **Preserve on restore** — originals, variants, attrs, tags, favorites, hidden, visibility, description, embeddings.
5. **Quota** — trashed bytes still count; empty trash frees quota.
6. **Restore rules** — `now < purge_after` required else `TRASH_EXPIRED` (410); live restore no-op; purged → `FILE_NOT_FOUND`; re-trash no-op (no `purge_after` extend).
7. **Pins** — retention never trashes pinned; user may; auto-purge of expired trash ignores pin.
8. **Incomplete uploads** — cannot trash; use abort.
9. **Derived files** — independent of source trash/restore.
10. **Concurrency** — conditional updates in transactions; test SQLite/Postgres/MySQL.
11. **Auto purge** — even when `retention.enabled=false`; report `trashPurged` additively.

## Config

| Option | Env | Default |
| --- | --- | --- |
| `trash.enabled` | `FILEVORA_TRASH_ENABLED` | `false` |
| `trash.retentionDays` | `FILEVORA_TRASH_RETENTION_DAYS` | `30` (1–3650) |

Wire into Zod, env map, `schemas/config.schema.json`, `docs/configuration.md`, `.env.example`, init templates, `docs/stability.md` safe-defaults table.

## Public API (additive)

**SDK:** `trash`, `restore`, `purge`, `delete(..., { permanent? })`, `trashMany`/`restoreMany`, `emptyTrash`, list `trashed`, get/getMany `includeTrashed`, `FileRecord` trash fields.

**HTTP:** `POST .../trash|restore|purge`, batch `POST /files/trash|restore`, `POST /trash/empty`, `GET /files?trashed=`, `DELETE ?permanent=true`. Authorize ops: `file.trash`, `file.restore`, `file.purge`, `trash.empty`. Route-table order for static paths.

**Events:** `file.trashed`, `file.restored`, `file.purged` (schemaVersion 1).

**CLI:** `filevora trash purge-expired`, `filevora trash stats`.

**Doctor:** enabled/days, expired backlog, missing cleanup loop warning.

**MCP:** trash/restore or list filter only — **never** purge/empty tools.

**Docs:** `docs/trash.md`, `docs/agents/trash.md`, skill, llms, README, host-integration, retention docs, access-control, production-checklist, OpenAPI, `TRASH_EXPIRED`, ADR 0033, capability `trash` tested + manifest regenerate.

## Key code anchors (current 1.0.1)

- `FileService.delete` ~L2394 in `packages/filevora/src/server/service.ts` — immediate S3 + tombstone.
- Live queries use `deleted_at IS NULL` only (get/list/search/quota/delivery) — must become live-file helper.
- `runCleanup` / `planRetention` in `packages/filevora/src/retention/` — grace via `deleted_at` + `grace_until`.
- Schema: `packages/filevora/src/metadata/host-schema.ts` (`grace_until` already exists).
- HTTP: `route-table.ts`, `http/index.ts`.
- Webhooks: `webhooks/payload.ts`.

## Ground rules for implementers

- Additive only; no public renames/removals; do not change existing default meanings.
- Edit `capabilities.hand.json` then `pnpm manifest` — never hand-edit generated manifests.
- Never read/write `.env.release.local`.
- Do **not** bump package version or run `pnpm release` inside substeps — parent orchestrator releases `1.1.0` after the feature is complete.
- Prefer graphify → Read/Grep/Glob for exploration; Shell for `pnpm` / tests / graphify CLI only.
- Agent-facing docs must stay clear enough for an integrating coding agent.

## Subplan files

1. `.cursor/plans/filevora-1.1-trash-step-01-adr-config.plan.md`
2. `.cursor/plans/filevora-1.1-trash-step-02-migration.plan.md`
3. `.cursor/plans/filevora-1.1-trash-step-03-service-core.plan.md`
4. `.cursor/plans/filevora-1.1-trash-step-04-retention.plan.md`
5. `.cursor/plans/filevora-1.1-trash-step-05-delivery-jobs.plan.md`
6. `.cursor/plans/filevora-1.1-trash-step-06-http-sdk.plan.md`
7. `.cursor/plans/filevora-1.1-trash-step-07-events-cli-doctor.plan.md`
8. `.cursor/plans/filevora-1.1-trash-step-08-docs-manifest.plan.md`
9. `.cursor/plans/filevora-1.1-trash-step-09-tests.plan.md`
10. `.cursor/plans/filevora-1.1-trash-step-10-changelog.plan.md`

## Execution protocol (orchestrator)

For each substep: implement subagent → review/improve subagent → commit.  
After all substeps: feature-wide review subagent → commit if needed → push → `pnpm release 1.1.0` (or `minor`).

## Acceptance

All items in the source prompt Tests section (1–17), `pnpm run ci`, Redis tests, and docker/recipes expectations from AGENTS.md as applicable before release.
