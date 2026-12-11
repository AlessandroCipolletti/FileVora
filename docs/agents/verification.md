# Verification

Run from the repository root:

```bash
pnpm run verify
```

That runs `pnpm run ci` (typecheck, ESLint, Prettier, knip, madge circular-import check, `pnpm manifest:check`, and `pnpm schema:check`), a Redis pre-flight, and then the Node test runner. Use `pnpm run ci`, not bare `pnpm ci`. Typecheck runs `tsc --noEmit` and then `vite build`. The pre-commit hook runs `pnpm run ci` only.

For the full networked suite (Redis, MinIO, PostgreSQL, and MySQL):

```bash
pnpm test:docker
```

For runnable example recipes:

```bash
pnpm services:up
REDIS_URL=redis://127.0.0.1:16379 pnpm run recipes
pnpm services:down
```

Key verification invariants:

- `packages/filevora/test/foundations.test.ts` covers config precedence, redaction, serverless rejection, the browser bundle, the capability allowlist, the CLI, and the fixture import.
- A feature in `docs/agents/capabilities.json` may be `tested` only if that test allowlists it. Edit `docs/agents/capabilities.hand.json`, then run `pnpm manifest`.
- `packages/filevora/test/schema-upgrade.test.ts` and `pnpm schema:check` verify forward-only database migrations from `0.5.x` across SQLite, PostgreSQL, and MySQL.
- `packages/filevora/test/docs.test.ts` and `packages/filevora/test/feature-docs.test.ts` enforce doc links, API/route/error parity, and experimental feature labeling.

See [docs/verification.md](../verification.md) for the full verification guide and CI pipeline overview.
