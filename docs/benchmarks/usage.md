# Usage report benchmark (PostgreSQL)

Measures `files.getUsage` on a large tenant. Seeds rows with bulk SQL (not 100k real uploads) so the number reflects aggregate query cost with the 1.2.0 usage indexes, not upload throughput.

Decision: [ADR 0034](../../adr/0034-tenant-usage-and-quotas.md). Script: [`scripts/benchmark-usage.ts`](../../scripts/benchmark-usage.ts).

## Procedure

```bash
pnpm services:up
pnpm build
REDIS_URL=redis://127.0.0.1:16379 \
FILEVORA_POSTGRES_URL=postgres://filevora:filevora@127.0.0.1:15432/filevora \
node --experimental-strip-types scripts/benchmark-usage.ts
```

Optional: `FILEVORA_USAGE_BENCH_FILES=100000` (default).

The script creates an isolated Postgres schema, inserts N verified file rows for one tenant, times a cold `getUsage({ fresh: true })` and a warm (Redis-cached) read, then drops the schema.

## Recorded numbers

| Date | Host | Postgres | Files | Seed | Cold `getUsage` | Warm (cached) |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-12-12 | local Docker (`docker-compose.test.yml` Postgres 16) | 16 | 100_000 | 3839 ms | 261.59 ms | 0.4 ms (`cached: true`) |

Re-run the script to refresh these numbers (`seedMs`, `coldGetUsageMs`, `warmGetUsageMs`).

## How to read the results

- Cold path is what product UIs pay when the cache misses or `fresh=true`.
- Warm path should be sub-millisecond to a few ms when Redis answers under `filevora:usage:`.
- If cold latency on ~100k files is still too high for a storage bar after indexes + a 30s cache, revisit a maintained counters table (rejected for 1.2.0 in ADR 0034).
