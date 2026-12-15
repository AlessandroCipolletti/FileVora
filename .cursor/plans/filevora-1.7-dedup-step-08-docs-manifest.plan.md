---
name: "Filevora 1.7 Dedup — Step 08: Docs, manifest, skill"
overview: "Agent-ready dedup docs, capability contentDedup tested, skill stop conditions, config and security cross-links. Regenerate manifests. No version bump."
todos:
  - id: docs
    content: "docs/dedup.md, docs/agents/dedup.md, reference, OpenAPI, configuration, security, trash, usage"
    status: completed
  - id: skill
    content: "Skill need row and stop conditions for tenant scope, instant upload, and collapse"
    status: completed
  - id: manifest
    content: "capabilities.hand.json contentDedup tested, foundations allowlist, pnpm manifest"
    status: completed
isProject: true
---

# Step 08 — Docs, manifest, skill

Write so a coding agent can enable dedup without reading the ADR. Match the tone of `docs/agents/trash.md` and `skills/filevora/SKILL.md`.

## Pages

`docs/dedup.md` covers: exact bytes per tenant; `store` / `share` / `return-existing` and when to use each; owner vs tenant scope; instant upload and why it is owner-only; what is shared vs per-file; text files (checksum, text column duplicated); reference-counted deletion and what erasure means; logical quota vs `physicalOriginalBytes` / `dedupSavedBytes`; trash, HLS, jobs (`succeeded` + `reason=deduplicated`), events (`deduplicated: true`); descriptions reuse; `findDuplicates`, the report, `?checksum=`; scan and backfill; a UX line the host can show ("You already uploaded this file. Use the existing one?"); out of scope (cross-tenant, perceptual, chunk-level).

`docs/agents/dedup.md`: short. Defaults, the three modes, the two stop conditions, links to the full page and the error `DEDUP_NOT_ALLOWED`.

Also update:

- README feature list (one accurate sentence; do not claim behavior tests do not cover).
- `llms.txt` and `llms-full.txt`.
- `docs/trash.md`, `docs/usage-and-quotas.md` (cross-links).
- `docs/access-control.md`, `docs/security.md` (dedup attack, existence oracle, owner-only instant upload, disclose default).
- `docs/agents/production-checklist.md`.
- `docs/configuration.md`, `.env.example`, init templates, safe-defaults table in `docs/stability.md`.
- `schemas/config.schema.json` via the generator (`pnpm manifest`), not by hand.
- `docs/reference/cli.md` for `dedup scan` and `dedup backfill`.
- Error page `docs/errors/DEDUP_NOT_ALLOWED.md` if other errors have pages and a test requires it.
- OpenAPI / route reference so the new routes and `onDuplicate` appear. Follow how trash routes were documented.
- `docs/agents/capabilities.hand.json`: `"contentDedup": "tested"`. Note that it is off by default.
- `packages/filevora/test/foundations.test.ts` tested allowlist: add `contentDedup`.
- Integration map: add `dedup` the same way `trash` and `usage` were added (`filevora.integration.json` or the hand source the generator reads). Then `pnpm manifest`. Never edit generated `capabilities.json` copies by hand.

## Skill

`skills/filevora/SKILL.md` table row:

Need: avoid duplicate uploads / reuse identical files / save storage.  
Feature: `dedup.mode` + `onDuplicate`. Link `docs/agents/dedup.md`.  
Opt-in: default `off`. `scope=tenant` and `instantUpload` are off until the user explicitly asks.

Stop conditions (skill list and `skills/filevora/references/stop-conditions.md`):

- Never enable `dedup.scope=tenant` or `dedup.instantUpload` without the user's explicit decision.
- Never run `filevora dedup backfill --collapse` without a reviewed dry run (`--dry-run` first).

Mention new tables `filevora_contents` and `filevora_content_versions` in the "show planned tables" step.

## Doc tests

Run the doc-honesty tests the repo already has (route list, env vars, CLI commands, capabilities, error codes). Fix every failure by documenting the real surface, not by weakening the test.

`pnpm manifest:check` must pass.

## Done when

- An agent can follow `docs/agents/dedup.md` and the skill row to turn dedup on safely.
- Generated manifests match the hand file.
- No package version change and no CHANGELOG release heading yet (step 09).
