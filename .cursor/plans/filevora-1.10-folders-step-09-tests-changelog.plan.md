---
name: "Filevora 1.10 Folders — Step 09: tests and changelog"
overview: "Close gaps in the prompt's test matrix on SQLite and, where the suite already runs them, Postgres and MySQL. Unreleased changelog. No version bump."
todos:
  - id: matrix
    content: "Every test bullet in the master plan is implemented and passing"
    status: completed
  - id: dialects
    content: "Schema and folder behavior on Postgres and MySQL when the suite already uses them"
    status: completed
  - id: changelog
    content: "Unreleased 1.10.0 notes, including migrate, default off, displayName, allowlists"
    status: completed
isProject: true
---

# Step 09 — Test matrix and changelog

Master: `.cursor/plans/filevora-1.10-folders.plan.md`, section "Tests the prompt requires".

Walk that list against `packages/filevora/test`. Add the missing cases. Do not weaken, skip, or `test.skip` an existing test to make a new one pass. Do not lower an assertion.

## Dialects

`schema-upgrade.test.ts` already runs SQLite, Postgres, and MySQL when `FILEVORA_DATABASE_URL` or the suite's dialect env is set. The folder migration assertions from step 01 must run on each dialect that file already covers, not only SQLite.

Behavior tests that need Postgres or MySQL should follow an existing pattern (a `dialect` env, or `pnpm test:docker`). If the default `pnpm test` is SQLite plus whatever Redis the preflight finds, keep the new behavior tests on that path so `pnpm test` exercises them. Add a dialect case only where the file already loops dialects. The null-parent sibling unique check is the one that differs on Postgres: two root folders with the same name must still be `FOLDER_NAME_TAKEN` there, because the lock is in the service, not a UNIQUE index.

## Changelog

Edit `CHANGELOG.md` under `## Unreleased` only. Do not add a `## 1.10.0` heading. `pnpm release minor` moves Unreleased into that heading and bumps the version. Do not edit `packages/filevora/package.json`, `src/version.ts`, or `.env.release.local`.

### Added

- Optional folders, default `FILEVORA_FOLDERS=false` / `defaults.folders`. Production hosts run `filevora migrate`. The migration adds `filevora_folders`, `filevora_assets.parent_id` (null, the root), and `filevora_assets.display_name`. Existing rows get `displayName` equal to their id, not `original_name`. A file id still finds the same object. Object keys do not change.
- Routes and client methods. Point at `docs/agents/folders.md` and ADR 0042.
- `GET /files` without `parent` is unchanged. `parent=root` or a folder id is opt-in.
- `PATCH /files/:id/name` works while folders are off.
- Delete reattaches children and does not delete bytes. Trash does not reattach and does not trash children.
- New event-log names, ids only. Authorize allowlists must include `folder.create`, `folder.list`, `folder.contents`, `folder.rename`, `folder.move`, `folder.delete`, `folder.trash`, `folder.restore`, `file.move`, and `file.rename`, or those calls are forbidden. Hosts that `return true` are unchanged.
- Contents page shape, in one sentence: mixed folders then files, derived ready URLs signed in process, `last_accessed_at` not updated.

### Changed

- None for hosts that leave the flag off, except additive response fields `parentId` (null) and `displayName` (the id until rename).

## Done when

- The prompt's test bullets have a test each. Name the test file in the commit message later; do not commit in this step.
- `pnpm exec` targeted tests for the new files pass. If `pnpm test` is reasonable, run it. Do not start `pnpm release`.
- `CHANGELOG.md` Unreleased section describes the feature.
