# ADR 0030: Experimental features policy for 1.0

- Status: Accepted
- Date: 2026-12-11

## Context

As Filevora prepares for 1.0, its capability manifest (`docs/agents/capabilities.json`) needs to distinguish between features covered by the 1.0 semver stability promise (`tested`) and features that are shipped and covered by automated tests but still evolving (`experimental`).

Two shipped features do not yet warrant a 1.0 stability guarantee:

1. **Semantic search (`semanticSearch`)** — uses the multimodal `gemini-embedding-2` model, stores vectors in `filevora_asset_embeddings`, performs an in-process linear cosine scan, has no bulk reindex command, and relies on a provisional default similarity threshold (`minScore: 0.65`) that has not yet been calibrated across diverse production corpora.
2. **AI diagnostics (`aiDiagnostics`)** — `explainError(error, explainer?)` and `FILEVORA_DIAGNOSTICS_AI_*` expose a redacting in-process `Explainer` hook, with no built-in OpenAI, Anthropic, or Gemini HTTP provider integration. Previously, `packages/filevora/src/diagnostics/explain.ts` also carried three unused duplicate legacy webhook helpers (`signWebhook`, `verifyWebhook`, `assertWebhookTarget`) superseded by `packages/filevora/src/webhooks/deliver.ts`.

## Decision

1. **Add `experimental` to the manifest feature status enum** in `docs/agents/capabilities.schema.json`, `packages/filevora/src/manifest/build.ts`, and `scripts/generate-manifest.ts`.
   - `experimental` means: shipped in the package and covered by automated tests in this repository, but **excluded from the 1.0 semver stability promise**. Behavior, defaults, configuration keys, or signatures may change in minor releases.
   - `packages/filevora/test/foundations.test.ts` maintains an explicit `experimentalNow` allowlist alongside `testedNow`, so a feature cannot be marked `experimental` without automated test coverage and an explicit allowlist entry.
2. **Mark `semanticSearch` as `experimental`** in `docs/agents/capabilities.hand.json`:
   - Add `@experimental` JSDoc to `files.semanticSearch`, `client.semanticSearch`, `SemanticSearchFilesInput`, `SemanticSearchFileHit`, and `SemanticSearchFilesPage`.
   - Mark `POST /files/semantic-search` with `experimental: true` in `HTTP_ROUTES` (reflected in `catalog.endpoints`, `schemas/openapi.json` via `x-filevora-experimental`, and `docs/reference/rest-api.md`).
   - Mark `FILEVORA_EMBEDDING_MODEL`, `FILEVORA_EMBEDDING_DIMENSIONS`, `FILEVORA_SEMANTIC_SEARCH_MIN_SCORE`, and `FILEVORA_SEMANTIC_SEARCH_MAX_RESULTS` with `experimental: true` in `ENV_OPTION_MAP` (reflected in `catalog.env` and `docs/configuration.md`).
   - Prefix the MCP tool `semantic_search_files` description with `[Experimental]`.
3. **Keep `aiDiagnostics` as `experimental` and clean up `diagnostics/explain.ts`**:
   - Keep `explainError`, `Explainer`, and `FILEVORA_DIAGNOSTICS_AI_*` (whose safe defaults were audited in [ADR 0029](0029-safe-defaults-1.0.md)) rather than removing a useful redacting hook, and mark `aiDiagnostics` as `experimental` in `capabilities.hand.json`.
   - Add `@experimental` JSDoc to `Explainer` and `explainError` clarifying that it is an in-process hook with no built-in LLM provider client.
   - Mark `FILEVORA_DIAGNOSTICS_AI_*` with `experimental: true` in `ENV_OPTION_MAP`.
   - Remove the unused duplicate legacy webhook helpers (`signWebhook`, `verifyWebhook`, `assertWebhookTarget`) from `packages/filevora/src/diagnostics/explain.ts`; webhook signing and verification remain in `packages/filevora/src/webhooks/deliver.ts` (`verifyWebhookSignature`).
4. **Enforce documentation honesty with an automated test**:
   - Surface `experimental` status in `README.md`, `llms.txt`, `llms-full.txt`, `skills/filevora/SKILL.md`, `skills/filevora/references/descriptions-privacy.md`, `docs/search.md`, `docs/agents/search.md`, `docs/reference/sdk-api.md`, `docs/reference/rest-api.md`, `docs/configuration.md`, `.env.example`, and `filevora.integration.json` (`experimental_capabilities`, `experimental_features`).
   - `packages/filevora/test/docs.test.ts` asserts that every feature marked `experimental` in `capabilities.json` is explicitly labeled experimental across `README.md`, `llms.txt`, `llms-full.txt`, `skills/filevora/SKILL.md`, reference docs, and `filevora.integration.json`.

## Consequences

- Agents and human integrators can rely on `tested` features under 1.0 semver while getting a clear, machine-readable and human-readable warning before adopting `semanticSearch` or `aiDiagnostics`.
- Promoting an experimental feature to `tested` in a future minor release only requires updating `capabilities.hand.json`, removing the experimental markers and allowlist entry, and running `pnpm manifest`.
