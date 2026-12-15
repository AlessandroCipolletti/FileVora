# Step 08 — Telemetry, docs, manifest (1.9.0)

## Telemetry

- Processing step `placeholder` in catalog; metric `filevora.placeholder.duration` (histogram, no hash/color attrs).
- Grafana panel + `docs/observability.md` row; never log hash values.

## Docs

- `docs/placeholders.md`, `docs/agents/placeholders.md`
- README, `llms.txt`, `llms-full.txt`, `docs/security.md`, `docs/presets.md`, `docs/frameworks.md`
- `docs/reference/events.md`, telemetry reference via `pnpm manifest`
- Skill row in `skills/filevora/SKILL.md` / agents capabilities hand json

## Manifest

- `capabilities.hand.json`: `placeholders` tested + allowlist in `foundations.test.ts`
- `filevora.integration.json` mapping
- Recipe: upload image + video, print placeholders from list

## Done when

- `pnpm manifest:check`, observability dashboard test, mcp-docs if touched.