# 0025. Zero-infrastructure evaluation path

Checked on 11 December 2026.

## Context

The quick start needs a host database, Redis, and S3 or MinIO. An agent or developer who only wants to see an upload work must start Docker first.

The SDK already has the pieces for a faster path. `filevora/testing` opens a temporary SQLite metadata file, starts an in-process path-style S3 emulator, and runs processing synchronously when `env` is `test`. `processing.mode: "sync"` is accepted only in that environment. `src/config/load.ts` rejects it otherwise.

The open question was whether this path needs a new mode. It does not. The existing `sync` setting and the `filevora/testing` helpers are enough.

## Decision

The 60-second evaluation path is `createTestFiles()` from `filevora/testing`. It is for local evaluation and automated tests only. It is not a production configuration.

1. `createTestFiles()` uses a temporary SQLite metadata file, the in-process S3 emulator, and `processing.mode: "sync"` with `env: "test"`. No Docker, S3 credentials, or running Redis server is needed.
2. In sync mode, jobs run in the caller and carry the id `inline_${assetId}`. An upload helper returns an asset in the `ready` state.
3. `sync` stays rejected outside `env: "test"`. This path adds no new option, mode, or storage driver.
4. The `filevora/testing` documentation and the `createTestFiles` JSDoc say the path is for evaluation and tests, not production.
5. `test/testing-helpers.test.ts` proves the path. It uploads a PNG with `createTestFiles({ queue: { redisUrl: 'redis://127.0.0.1:1' } })`, checks the image preset and delivery URLs, and checks that `doctor()` reports `ok: false` with a failing `redis` check when Redis is absent.

## Consequences

- An agent can verify an upload end to end without Docker, following `docs/agents/testing.md`.
- The production boundary is the `sync` guard in `load.ts` plus the documentation. A host can still set `env: "test"` in production. `doctor()` does not report the test environment as a warning, so it will not flag that setting. Docs and the agent skill tell hosts not to do it.
- No mode was added, so `doctor` was not changed. A future mode needs its own ADR and its own `doctor` warning.
- Production stays on the stored-mode stack in [ADR 0023](0023-stored-s3-redis.md): host database metadata, S3 or MinIO bytes, and BullMQ on Redis.
