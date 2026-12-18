# Agents working in this repository

Filevora is the public npm SDK. Do not add billing, accounts, API-key issuance, a customer dashboard, UI components, or a hosted control plane. A separate private project will provide paid hosting later.

An agent integrating Filevora into another application starts at [llms.txt](llms.txt), [skills/filevora/SKILL.md](skills/filevora/SKILL.md), and [docs/agents/host-integration.md](docs/agents/host-integration.md). This file is for changing the SDK itself.

## Commands

From the repository root, with pnpm and Node `>=22.13`:

```bash
pnpm install
pnpm dev
pnpm dev:client
pnpm run ci
pnpm run verify
pnpm test:docker
pnpm run recipes
pnpm services:up
pnpm services:down
```

`pnpm dev` runs Vite in library mode with `--watch`. Each file under `packages/filevora/src` is emitted as its own ES module in `dist/`, which is what the tests, the CLI, and the worker child import. `pnpm dev:client` is the Vite dev server for the browser entry only (`packages/filevora/dev/index.html` on `http://127.0.0.1:5176`; see `../LOCAL_DEV_PORTS.md`). That page is not published.

`pnpm build` is `vite build`. Vite writes the JavaScript and, through `vite-plugin-dts`, the `.d.ts` files. `tsc` still typechecks (`pnpm typecheck` runs `tsc --noEmit` on `src`, `vite.config.ts`, the tests, and the fixture). `tsc` does not emit the JavaScript.

`pnpm run ci` typechecks, runs ESLint and Prettier, runs knip, runs madge for circular imports, checks generated manifests/schemas (`pnpm manifest:check`), and checks database schema drift (`pnpm schema:check`). The pre-commit hook runs that script and blocks the commit when it fails. pnpm treats bare `pnpm ci` as its own command, so use `pnpm run ci`.

`pnpm run verify` runs `pnpm run ci`, a Redis pre-flight, and then the package tests. Do not call bare `pnpm ci`. pnpm reserves that word and does not run the script.

`pnpm test` and `pnpm run verify` first run `pnpm test:preflight`. It stops with a message pointing to `pnpm test:docker` when `REDIS_URL` is unset or nothing answers there. The tests themselves are not weakened.

`pnpm run recipes` also needs Redis. It reads `REDIS_URL` and stops before the first recipe when Redis is unset or does not answer. Start the services with `pnpm services:up`, then run `REDIS_URL=redis://127.0.0.1:16379 pnpm run recipes`. The monthly GitHub Actions workflow sets Redis for verify and recipes.

GitHub Actions: `.github/workflows/ci.yml` runs `pnpm run ci` on push and pull request to `main` or `master` (no tests). `.github/workflows/monthly.yml` runs `pnpm run verify` and `pnpm run recipes` on a schedule.

`pnpm test:docker` is the full local run. It starts `docker-compose.test.yml` (Redis, MinIO with buckets, Postgres, MySQL, pinned to the CI image versions, non-default host ports 16379, 19200, 15432, 13306, tmpfs data), runs `pnpm test` with the variables from `scripts/test-env.ts` so no networked test skips, and always runs `docker compose down -v` afterwards while keeping the test exit code. `pnpm services:up` and `pnpm services:down` start and stop the services alone. `pnpm release` and `pnpm release:dry` run the tests through the same path. The end-user setup is stored metadata, S3 or MinIO, and BullMQ on `REDIS_URL`. Keep `docker-compose.test.yml`, `scripts/test-env.ts`, and `.github/workflows/ci.yml` consistent; `scripts/docker-services.test.ts` checks it.

Useful pieces:

```bash
pnpm build
pnpm typecheck
pnpm lint
pnpm knip
pnpm circular
pnpm test
node packages/filevora/bin/filevora.js --help
```

Tests use Node's built-in runner and TypeScript strip types. Do not use Bun. The browser check bundles both `src/client/index.ts` and `dist/client/index.js` with esbuild and rejects Node built-ins.

## Layout

- `packages/filevora` is the only published package. Public imports are `filevora/server`, `filevora/client`, `filevora/http`, `filevora/next`, `filevora/express`, `filevora/fastify`, `filevora/hono`, `filevora/react`, `filevora/worker`, `filevora/types`, `filevora/testing`, `filevora/manifest`, and the experimental `filevora/mcp` ([ADR 0038](adr/0038-mcp-server.md)).
- The MCP tool, resource, scope, and limit catalog is pure data in `packages/filevora/src/mcp/catalog.ts`. The manifest (`catalog.mcp`) and the generated region of `docs/mcp.md` come from it through `pnpm manifest`; `packages/filevora/test/mcp-docs.test.ts` checks they agree. A new `filevora mcp` flag goes into both `parseMcpArgs` and `MCP_TRANSPORTS.stdio.flags`.
- `src/client` must not import Node built-ins, `sharp`, or cloud SDKs. `packages/filevora/test/foundations.test.ts` bundles the source and the Vite output with esbuild to enforce that.
- Do not point `new URL('./file.js', import.meta.url)` at a local module. Vite rewrites that into an inlined asset. The worker child path is `path.join(dirname, 'child.js')` so `dist/worker/child.js` stays a real file.
- Processing progress is SSE consumed with `fetch`, so the host `Authorization` header is preserved. Polling is the fallback. Do not store signed URLs in the resume store. `history()` refetches them. See `adr/0017-processing-progress-channel.md` and `adr/0018-upload-history-storage.md`.
- Encoding jobs go to BullMQ on `REDIS_URL`. Do not put the asset registry in Redis. The same Redis may cache delivery URL maps under `filevora:delivery:`. Metadata always uses the host database. `FILEVORA_DATABASE_URL` is required. The URL scheme picks PostgreSQL, MySQL/MariaDB, or SQLite. `filevora migrate` creates all 12 Filevora tables; the canonical list is in [docs/configuration.md](docs/configuration.md#feature-notes). Object keys are `{tenantHash}/{fileId}_{version}.{ext}`. Object bytes are S3 or MinIO.
- Local `pnpm run ci` and the Husky pre-commit hook run the same checks as GitHub Actions `ci.yml` (no tests). Heavier runs use `pnpm run verify` and `pnpm test:docker`.
- No hand-written TypeScript file under `packages/filevora` or `scripts/` may exceed 1,000 lines. `pnpm lines:check` enforces that in `pnpm run ci`. Splitting a file keeps the public behavior and the existing barrel path. The internal map is in [docs/architecture.md](docs/architecture.md).
- Examples under `examples/` are host-app wiring. The SDK does not ship a UI.
- Architecture choices live in `adr/`. Change a decision with a new ADR, not a silent edit.
- Public API boundary, semver rules, deprecation policy, migration guarantees, and audited safe defaults live in [docs/stability.md](docs/stability.md) ([ADR 0032](adr/0032-stability-policy.md)).
- Public environment variables are unified under `FILEVORA_*` (with `REDIS_URL` as the sole exception); HTTP routes use `/uploads/*` and `/files/*` ([ADR 0027](adr/0027-configuration-surface-1.0.md), [ADR 0028](adr/0028-public-naming-and-routes-1.0.md)).
- Experimental features (`semanticSearch`, `aiDiagnostics`, `hlsOutput`, `observability`, and `mcpDataTools`) are shipped and tested, marked `"experimental": true` in `docs/agents/capabilities.json`, and excluded from the 1.0 semver stability promise ([ADR 0030](adr/0030-experimental-features.md)).

## Git and collaboration

- Direct pushes to `main` or `master` are for the repository owner only. Other contributors use pull requests.
- On GitHub, protect the default branch: require a pull request before merge and restrict who can push (owner only).

## Rules that tests enforce

- Do not mark a feature `tested` in `docs/agents/capabilities.json` unless `packages/filevora/test/foundations.test.ts` allowlists it. Edit `docs/agents/capabilities.hand.json`, then run `pnpm manifest`. That writes `docs/agents/capabilities.json` and `packages/filevora/capabilities.json`. `pnpm manifest:check` fails when either copy differs from the generator. Do not edit the generated files by hand.
- Do not claim upload, FFmpeg, S3, or Postgres behavior in the README until a test demonstrates it.
- Never log signing secrets, S3 secrets, database URLs, or cloud keys. Use `redactConfig` / `redactValue`.
- Do not trust `ownerId` or `tenantId` from a browser body. The HTTP adapter must take them from the host `authenticate` callback.
- Do not accept arbitrary shell or FFmpeg argument strings from requests.
- Do not download FFmpeg or other binaries on install.

## Current state

Filevora requires a host database (`FILEVORA_DATABASE_URL`), BullMQ on `REDIS_URL`, and S3 or MinIO. `filesystemStorage` is unsupported. See `adr/0023-stored-s3-redis.md`.

The package is published on npm as `filevora`. Publishing is a maintainer action, `pnpm release` (see `docs/releasing.md`), including `pnpm release rc` for a release candidate. That command needs Docker for the full tests. Agents working on this repository may run `pnpm release`, `pnpm release rc`, or `pnpm release:dry` only when the user explicitly asks for a release in the current request. Never run them on your own initiative, as part of another task, or because a change looks ready to ship. This rule applies to the coding agents the maintainer uses to change this SDK. It does not apply to applications or agents that install `filevora` from npm. Agents must never read or write `.env.release.local`.

## Release history

The record of releases and breaking changes is in `CHANGELOG.md`. Verification procedures (CI jobs, Docker full suite, recipes, schema upgrade tests, and doc tests) are documented in `docs/verification.md`.
