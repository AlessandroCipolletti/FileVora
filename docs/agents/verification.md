# Verification

Run from the repository root:

```bash
pnpm run verify
```

That runs `pnpm run ci` (typecheck, ESLint, Prettier, knip, and a madge circular-import check) and then the Node test runner. The script is `pnpm run ci`, not bare `pnpm ci`. Typecheck runs `tsc --noEmit` and then `vite build`. The pre-commit hook runs `pnpm run ci` only. GitHub Actions runs typecheck, lint, knip, circular, build, and the test jobs as separate pipeline nodes. Local `pnpm run ci` and `pnpm run verify` are unchanged.

M0 checks:

- `packages/filevora/test/foundations.test.ts` covers config precedence, redaction, managed-provider rejection, serverless rejection, the browser bundle, the capability allowlist, the CLI, and the fixture import.
- A feature in `docs/agents/capabilities.json` may be `tested` only if that test allowlists it. Edit `docs/agents/capabilities.hand.json`, then run `pnpm manifest`.

Record command output in `docs/verification.md` after a real run. Do not paste expected output before the command has run.
