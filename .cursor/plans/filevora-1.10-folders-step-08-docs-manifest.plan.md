---
name: "Filevora 1.10 Folders — Step 08: docs and manifest"
overview: "Doctor, optional parentId on webhook and progress, agent docs, capability folders tested, manifest."
todos:
  - id: doctor
    content: "Doctor check passes when folders are off"
    status: completed
  - id: envelopes
    content: "Optional parentId on webhook and progress without a schemaVersion bump"
    status: completed
  - id: docs
    content: "Agent page, list docs, llms.txt, skill, access-control operations"
    status: completed
  - id: manifest
    content: "capabilities.hand.json tested plus foundations allowlist, then pnpm manifest"
    status: completed
isProject: true
---

# Step 08 — Docs, doctor, manifest

Master: `.cursor/plans/filevora-1.10-folders.plan.md`.

The tests from steps 02–07 must already exist. Only then set the capability to `tested`.

## Doctor

In `packages/filevora/src/diagnostics/doctor.ts`, add a check next to `trashChecks`. `id: 'folders'`, `required: false`, `status: 'pass'` both when `defaults.folders` is false and when it is true. The message when false says the feature is off and folder routes return `FOLDERS_DISABLED`. It must not be `fail` or `warn`. When true, the message says migrate has to have created `filevora_folders` and that existing files stay at the root until moved. Do not open the database if the trash check does not. Doctor stays green with the default config.

## Webhook and progress

Existing webhook bodies and progress events may include optional `parentId`. Find the builder in `packages/filevora/src/webhooks/payload.ts` and the progress type in `packages/filevora/src/progress/`. Add the field when the file row has a parent, and `null` when it does not, if the builder already sends the file id. Do not bump `schemaVersion`. Do not add `folder.*`, `file.moved`, or `file.renamed` to `WEBHOOK_EVENT_NAMES`. Do not put signed URLs on the new event-log payloads.

Document the new event-log names in `docs/events.md` or `docs/reference/events.md` (whichever lists `file.trashed`): ids only, unknown names stay safe.

## Agent docs

- `docs/agents/folders.md`. State the default, `filevora migrate`, the routes, the operations an allowlist must add, `displayName` versus `originalName`, that `GET /files` without `parent` is unchanged, that delete reattaches, and that contents is the browser read. Link ADR 0042.
- A short section in the list doc the HTTP reference already uses (`docs/reference/rest-api.md` near the `GET /files` filters). Say an absent `parent` is the full list.
- `docs/access-control.md`: the new operation names, and that `return true` is unchanged.
- `llms.txt`: one bullet pointing at `docs/agents/folders.md`.
- `skills/filevora/SKILL.md`: one row in the task table. Default off. Do not enable `FILEVORA_FOLDERS` unless the host wants a folder tree. A file id still works. Do not build a UI component in the host from this SDK; call `listFolderContents`.
- `docs/configuration.md` if step 01's paragraph is thinner than the agent page: point at the agent page.

Do not document MCP tools for folders. Do not mark the feature experimental.

## Capability

`docs/agents/capabilities.hand.json`: `"folders": "tested"`.

`packages/filevora/test/foundations.test.ts`: add `folders` to the tested allowlist set (the array that already contains `placeholders`).

Run `pnpm manifest`. Do not hand-edit `docs/agents/capabilities.json` or `packages/filevora/capabilities.json`. `pnpm manifest:check` must pass.

If the README lists stable features in a short inventory, add one line that folders exist, default off, and point at `docs/agents/folders.md`. Do not claim upload or FFmpeg behavior. If the README has no such inventory, skip it. The agent page is the contract.

## Tests

- Doctor with default config: the folders check is `pass`.
- A webhook or progress fixture, if one is cheap, includes `parentId` and the same `schemaVersion` as before. Skip if the only way to assert it is a full processing run.
- `foundations.test.ts` allowlist test passes.

Do not commit. Do not bump the package version.
