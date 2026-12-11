# ADR 0027: Unified 1.0 Configuration and Environment Surface

Status: Accepted  
Date: 2026-12-11  
Supersedes: [ADR 0019](0019-lite-vs-stored-metadata.md) (alongside [ADR 0023](0023-stored-s3-redis.md))

## Context

Prior to 1.0, Filevora accumulated two environment variable prefixes (`FILES_*` and `FILEVORA_*`), duplicate env vars for the same setting (`FILES_SIGNING_SECRET` / `FILEVORA_SIGNING_SECRET`, `FILES_DEFAULT_VISIBILITY` / `FILEVORA_DEFAULT_VISIBILITY`, `FILES_REDIS_URL` / `REDIS_URL`, `FILES_POSTGRES_URL` / `FILEVORA_DATABASE_URL`, `FILES_SQLITE_PATH` / `FILEVORA_DATABASE_URL`), and dead options left over from removed architectures (`provider` / `cloud`, `storage.driver`, `storage.root`, `metadata.mode`, `metadata.driver`, `queue.driver`, `queue.pollIntervalMs`, `processing.mode: "inline" | "cloud"`). In addition, `FilesOptions` did not use `.strict()` Zod validation, so typos in options or env vars could silently be ignored.

## Decision

1. **Single env var prefix (`FILEVORA_*`) with `REDIS_URL` as the sole exception.**
   - Every Filevora environment variable uses the `FILEVORA_*` prefix.
   - `REDIS_URL` remains unprefixed because it is the standard convention across hosting platforms and Redis clients.
   - All `FILES_*` env vars and all duplicate env var pairs are removed without silent fallbacks.

2. **Removed dead options and error code.**
   - Removed `provider`, `cloud`, `ManagedProvider`, `FEATURE_NOT_AVAILABLE`, and the `managedProviderRejected` manifest feature.
   - Removed `storage.driver` (always S3-compatible) and `storage.root` (worker supervisor lock/state files live under `processing.tempDir` / `FILEVORA_WORKER_TEMP_DIR`).
   - Removed `queue.driver` (always BullMQ on Redis) and `queue.pollIntervalMs`.
   - Removed `metadata.mode`, `metadata.driver`, `metadata.filename`, and `modes: ['stored']` on HTTP route definitions.
   - Removed `processing.mode: 'inline'` and `'cloud'`; valid values are `'worker'`, `'distributed'`, and `'sync'` (`'sync'` only when `env === 'test'`).

3. **Coherent `FilesOptions` groups with `.strict()` Zod validation.**
   - `metadata` is renamed to `database` (`{ url, schema, autoMigrate }`).
   - `gemini` is split into `descriptions` (`{ enabled, apiKey, model, videoHeight, retryDelayMs, fetchImpl }`) and `search` (`{ embeddingModel, embeddingDimensions, minScore, maxResults }`).
   - Delivery URL cache settings (`FILEVORA_DELIVERY_URL_CACHE_ENABLED`, `FILEVORA_DELIVERY_URL_CACHE_TTL_SECONDS`) are first-class options on `delivery` (`cacheEnabled`, `cacheTtlSeconds`).
   - Malware scan settings (`FILEVORA_MALWARE_SCAN`, `FILEVORA_CLAMAV_HOST`, `FILEVORA_CLAMAV_PORT`) are first-class options on `safety` (`malwareScan`, `clamavHost`, `clamavPort`).
   - Every object schema in `filesOptionsSchema` uses `.strict()` so unknown keys fail immediately with `INVALID_CONFIG`.
   - `ENV_OPTION_MAP` defines the 1:1 mapping from every `envSchema` key to its `FilesOptions` path and default, and `pnpm manifest` generates the env-var table in `docs/configuration.md`.

4. **Diagnostic warnings for unknown and legacy env vars.**
   - `filevora doctor` includes an `env` check (`DOCTOR_UNKNOWN_ENV`, status `warn`) that inspects `process.env` for unknown `FILEVORA_*` variables and legacy `FILES_*` variables and suggests the closest valid variable name.

## Consequences

- Integrators migrating from 0.5.x must rename `FILES_*` env vars to `FILEVORA_*` (or `REDIS_URL`), rename `metadata` to `database`, split `gemini` into `descriptions` and `search`, and drop removed keys (`provider`, `cloud`, `storage.driver`, `storage.root`, `queue.driver`, `queue.pollIntervalMs`, `metadata.mode`, `metadata.driver`).
- Automated tests (`packages/filevora/test/config-surface.test.ts`) enforce that every manifest env var is read by `resolveConfig`, every schema option is documented in `docs/configuration.md`, no `FILES_*` env var names remain outside `CHANGELOG.md` and historical ADRs, and `doctor` warns on legacy or misspelled env vars.
