# ADR 0032: Stability Policy

- Status: Accepted
- Date: 2026-12-11
- Supersedes: [ADR 0015](0015-support-policy.md)

## Context

[ADR 0015](0015-support-policy.md) was written during M0 and recorded a local darwin / Node v26.5.0 check before CI, the `1.0` configuration surface, versioned event schemas, or the `experimental` feature tier existed. Ahead of `1.0.0`, users and coding agents need a single, explicit contract defining what is covered by semantic versioning, what is not public, how deprecations and database migrations behave in `1.x`, and the Node.js support floor.

## Decision

1. Publish [docs/stability.md](../docs/stability.md) as the canonical stability policy for `1.x` releases.
2. Cover the following surfaces under semver: package exports and TypeScript types, HTTP routes/methods/request & response shapes, error codes and HTTP statuses, progress event and webhook contracts (`schemaVersion: 1`, [ADR 0031](0031-versioned-events-and-webhooks.md)), env var names and config options, CLI commands/flags/`--json` output schemas, the capability manifest schema, and the database schema created by `filevora migrate`.
3. Exclude internal modules, database table internals beyond the migration contract, human-readable log text, and `experimental` features ([ADR 0030](0030-experimental-features.md)) from the semver guarantee.
4. Enforce a `1.x` deprecation policy: deprecated items keep working for at least one minor release, `filevora doctor` warns when they are used, and removal happens only in the next major release.
5. Keep database migrations forward-only, additive in minor releases, and safe to rerun (`filevora migrate`).
6. Maintain the Node.js engine floor at `>=22.13`; raising it requires a major release.
7. Document the complete audited safe defaults table from [ADR 0029](0029-safe-defaults-1.0.md) inside `docs/stability.md`.

## Consequences

- `adr/0015-support-policy.md` is superseded and retained as historical record without modification.
- `docs/stability.md` is linked from `README.md` (Maintenance section), `llms.txt`, `llms-full.txt`, `skills/filevora/SKILL.md`, and `AGENTS.md`.
