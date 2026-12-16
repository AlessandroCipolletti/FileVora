# Verification

Filevora is verified by automated CI checks, full-stack Docker test runs, runnable example recipes, database schema upgrade tests, and documentation-honesty tests. Historical release records live in [CHANGELOG.md](../CHANGELOG.md).

## Static and manifest checks

Run from the repository root:

```bash
pnpm run ci
```

`pnpm run ci` runs:

- `pnpm typecheck` (`tsc --noEmit` across `src`, `vite.config.ts`, tests, and fixtures, plus `vite build` for ESM and `.d.ts` output)
- `pnpm lint` (ESLint and Prettier)
- `pnpm knip` (unused files, exports, and dependencies)
- `pnpm circular` (madge circular-import check)
- `pnpm manifest:check` (verifies `docs/agents/capabilities.json`, `packages/filevora/capabilities.json`, `schemas/`, and `packages/filevora/schemas/` match `docs/agents/capabilities.hand.json`)
- `pnpm schema:check` (verifies database schema DDL matches `packages/filevora/test/fixtures/schema-0.5.x.json` so schema changes cannot drift without an upgrade test update)

The pre-commit hook runs `pnpm run ci`. Use `pnpm run ci`, not bare `pnpm ci`.

## Test suites

Tests use Node's built-in test runner (`node --test`) with TypeScript strip types on Node `>=22.13`.

`pnpm --filter filevora test` runs `scripts/package-tests.ts`, which calls `node --test` with a default timeout that depends on the Node version. On Node 24 and later, `--test-timeout=60000` applies to each test that does not declare its own `{ timeout }`. Node 22 and 23 also apply `--test-timeout` to each test file as a whole. On those versions a 60 s default cancelled the FFmpeg-heavy `hls-*.test.ts` files partway through, even though no test hung: they run many real HLS encodes, declare per-test budgets of 180–300 s, and take about 100 s on a 4 vCPU GitHub runner. So on Node 22 and 23 the launcher uses a 300 s per-file budget, which matches the longest per-test budget in the suite. The 60 s per-test guard is still enforced by every run on Node 24 or later, including CI's Node 24 job. Extra arguments are passed through. Test files replace the default glob, and flags take their values with `=`, for example `pnpm --filter filevora test --test-name-pattern=hls test/hls-jobs.test.ts`.

- **Local suite with Redis**: `pnpm run verify` runs `pnpm run ci`, checks `REDIS_URL` via `pnpm test:preflight`, and runs `pnpm test`.
- **Full Docker suite (recommended)**: `pnpm test:docker` starts Redis, MinIO (with buckets), PostgreSQL, and MySQL from `docker-compose.test.yml` (non-default host ports `16379`, `19200`, `15432`, `13306`; see `LOCAL_DEV_PORTS.md` at the workspace root), runs `pnpm test` with all networked service variables from `scripts/test-env.ts` so no networked test skips, and tears down the containers afterwards.
- **Browser bundle check**: `packages/filevora/test/foundations.test.ts` bundles both `src/client/index.ts` and `dist/client/index.js` with esbuild and fails if any Node built-in is imported.

## HLS output tests (experimental)

HLS output ([docs/hls.md](hls.md)) is experimental. Its tests live in `packages/filevora/test/hls-*.test.ts` plus `storage-batch-delete.test.ts`:

- `hls-ladder.test.ts` and `hls-config.test.ts`: pure (ladder, levels, bitrates, FFmpeg argument arrays, master playlist rendering, config and env validation).
- `hls-encode.test.ts`, `hls-storage.test.ts`, `hls-preset.test.ts`, `hls-delivery.test.ts`, `hls-jobs.test.ts`, `hls-doctor-cli.test.ts`: need `ffmpeg` and `ffprobe` on `PATH` and **skip** without them. Inputs are generated at test time with FFmpeg `lavfi` (`testsrc2`, `sine`); nothing is committed. Playlists are parsed with `m3u8-parser` (dev dependency) and segments probed with `ffprobe`.
- MinIO cases (`publish and switch on MinIO`, `HLS on MinIO: presigned redirects…`, `DeleteObjects removes 2500 keys on MinIO`) run when `FILEVORA_S3_ENDPOINT` is set (`pnpm test:docker` sets it); the PostgreSQL and MySQL concurrent-publish cases run when `FILEVORA_POSTGRES_URL` / `FILEVORA_MYSQL_URL` are set. Otherwise they skip and the in-process S3 emulator and SQLite cover the same paths.
- CI installs FFmpeg from the Ubuntu runner's apt in the test jobs. Browser playback (hls.js, Safari) is **not** tested; HTTP semantics are.

Run one file after `pnpm build`:

```bash
cd packages/filevora
REDIS_URL=redis://127.0.0.1:16379 node --experimental-strip-types --test test/hls-delivery.test.ts
```

The encode benchmark `scripts/bench-hls.ts` is a manual script, not a test: `pnpm test`, `pnpm run ci`, and GitHub Actions never run it. Run it after `pnpm build` with `node --experimental-strip-types scripts/bench-hls.ts --minutes 10` (needs only `ffmpeg` and `ffprobe`; no services). Method and recorded results: [docs/benchmarks/hls.md](benchmarks/hls.md).

## MCP server tests

The MCP server ([docs/mcp.md](mcp.md), [ADR 0038](../adr/0038-mcp-server.md)) is tested in `packages/filevora/test/mcp-*.test.ts`, driven by the official MCP client (`@modelcontextprotocol/client`, dev dependency) over stdio and Streamable HTTP:

- `mcp-transport` (stdio framing, both protocol eras, concurrency, cancellation, stdout purity, signals), `mcp-auth` (identity flags and variables, scopes, `--authorize`, `--list-tools`, the `mcp-*` doctor checks), `mcp-security` (removed `tenantId`/`env` arguments, redaction, untrusted content), `mcp-tools-read`, `mcp-tools-write`, `mcp-tools-delivery`, `mcp-tools-import`, `mcp-upload-local`, `mcp-resources`, `mcp-http` (handler, Host/Origin checks, 401 metadata, framework mounts, `createNextMcpHandlers`), `mcp-events` (`via: 'mcp'`), `mcp-telemetry`, `mcp-limits`, and `mcp-docs` (catalog and doc honesty). `frameworks-fastify-real.test.ts` mounts the handlers on real Fastify.
- `mcp-limits-redis.test.ts` needs Redis on `REDIS_URL` (shared budgets across handler instances, TTLs, fail-open and fail-closed).
- `mcp-sdk-absent.test.ts` preloads `test/fixtures/block-mcp-sdk.mjs` so the optional peer cannot resolve: the package, `filevora/mcp`, and the framework adapters import; `createFilesMcpHandler`, `createNextMcpHandlers`, and `filevora mcp` fail with the install hint; `filevora doctor` warns `DOCTOR_MCP_SDK` only when MCP is configured.
- The `mcp-stdio` recipe runs `filevora mcp` from the installed package with the official stdio client.

## Runnable recipes

```bash
pnpm services:up
REDIS_URL=redis://127.0.0.1:16379 pnpm run recipes
pnpm services:down
```

`pnpm run recipes` (`scripts/recipes.ts`) executes every example under `examples/` in its own process, checks its JSON success output, validates `filevora.integration.json` against the recipe list, and fails if any example README is a placeholder.

## Schema upgrade and drift checks

`packages/filevora/test/schema-upgrade.test.ts` seeds the static `0.5.x` schema fixture (`packages/filevora/test/fixtures/schema-0.5.x.json`) across SQLite, PostgreSQL, and MySQL, runs `migrate`, and verifies lossless data preservation and idempotency. `pnpm schema:check` (`scripts/check-schema-drift.ts`) fails CI if table DDL changes without updating the upgrade fixture.

## Documentation and contract tests

- `packages/filevora/test/docs.test.ts` and `packages/filevora/test/feature-docs.test.ts` check relative markdown links, export/CLI/route/error doc parity, README production/maintenance markers, experimental feature labeling, zero placeholder strings, recipe entrypoints, and manifest/schema sync.
- `scripts/docker-services.test.ts` checks consistency across `docker-compose.test.yml`, `scripts/test-env.ts`, `.github/workflows/ci.yml`, and `.github/workflows/monthly.yml`.
- Event and webhook tests validate real emitted `ProgressEvent` and `WebhookBody` payloads (`schemaVersion: 1`) against `schemas/progress-event.schema.json` and `schemas/webhook-body.schema.json`.

## Continuous integration

GitHub Actions `.github/workflows/ci.yml` runs `pnpm run ci` on every push and pull request to `main` or `master` (no tests). `.github/workflows/monthly.yml` runs `pnpm run verify` and `pnpm run recipes` on Node 22 and Node 24 on a schedule. Local pre-commit runs `pnpm run ci`; use `pnpm run verify` and `pnpm test:docker` before pull requests.
