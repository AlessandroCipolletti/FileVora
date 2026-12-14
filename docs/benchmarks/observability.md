# Observability overhead benchmark (experimental)

Observability is **experimental** in 1.5.0 ([ADR 0037](../../adr/0037-observability-opentelemetry.md), [ADR 0030](../../adr/0030-experimental-features.md)). This page measures what Filevora's OpenTelemetry instrumentation costs in the three situations a host can be in. Guide: [docs/observability.md](../observability.md#overhead). Script: [`scripts/bench-telemetry.ts`](../../scripts/bench-telemetry.ts).

## Procedure

```bash
pnpm build
pnpm services:up
REDIS_URL=redis://127.0.0.1:16379/15 node --experimental-strip-types scripts/bench-telemetry.ts
```

Use an **empty Redis database** (`/15` above): every counted-byte mutation (upload create and complete, delete, trash) invalidates the usage cache with a `SCAN` over the whole database, so with thousands of leftover BullMQ and progress keys from test runs the upload numbers measure that `SCAN` instead of telemetry (see [Upload latency and the Redis keyspace](#upload-latency-and-the-redis-keyspace)). The script prints the key count (`redisKeys`) and warns above 1000. `--help` lists the options.

Options: `--mode all|absent|api|sdk` (default `all`), `--runs <n>` (default 5), `--micro <n>` (calls per micro loop, default 200000), `--iterations <n>` (uploads per run, default 100), `--deliveries <n>` (default 2000), `--sample <ratio>` (default 0.1).

Each mode runs in its own child process, so no provider registered by one mode leaks into another:

| Mode | What the child has |
| --- | --- |
| `absent` | `@opentelemetry/*` cannot be resolved (the API-absent preload the tests use, `packages/filevora/test/fixtures/block-otel.mjs`): a host that did not install the optional peer. Same code path as `FILEVORA_OTEL_ENABLED=false`. |
| `api` | `@opentelemetry/api` installed, no SDK registered: the default when the API arrives transitively. |
| `sdk` | SDK 3.x registered globally like a host setup module: `TracerProvider` with `ParentBasedSampler(TraceIdRatioBasedSampler(0.1))` and a `BatchSpanProcessor`, a `MeterProvider` with a `PeriodicExportingMetricReader` (60 s interval), the AsyncLocalStorage context manager. Both exporters are no-ops, so the numbers are Filevora plus SDK, without network export. |

Two measurements per child:

1. **Micro.** `telemetryFor(config).span('filevora.upload.assemble', attrs, fn)` awaited in a loop, and the metric call-site pattern every Filevora call site uses (`if (tel.metering) tel.count(...)`), in nanoseconds per call after a warm-up. The `await` baseline is the same loop around a bare `async` function, for scale. The table also counts how often the attribute thunk ran (it must not run unless a span records).
2. **Macro.** `createTestFiles()` (SQLite in a temp dir, the in-process S3 emulator, `processing.mode: 'sync'`) behind `createFilesHandler`, driven with in-memory `Request` objects (no network): 1×1 PNG chunked uploads (`POST /uploads`, `PUT` part, `POST /uploads/:id/complete` with the default image processing in the request) and `GET /content/:token` deliveries of the original. 20 uploads and 100 deliveries warm up first. Reported: operations per second and p50/p95 latency.

Runs are interleaved (`absent`, `api`, `sdk`, then again) and every number below is the median of 5 runs.

## Machine

Maintainer's reference machine, measured on 2026-12-14 (second run, empty Redis database `redisKeys=0`):

| | |
| --- | --- |
| CPU | Apple M5 Max (arm64), 18 cores (6 performance + 12 efficiency) |
| Memory | 64 GiB |
| OS | macOS 27.2.1 (Darwin 27.2.0) |
| Node | 26.13.1 |
| OpenTelemetry | `@opentelemetry/api` 1.10.0, `sdk-trace` / `sdk-metrics` / `context-async-hooks` 3.1.2 |
| Redis | 7 (Docker, `pnpm services:up`) |

Options: `--runs 5 --micro 200000 --iterations 100 --deliveries 2000 --sample 0.1` (the defaults). **The numbers are indicative**: one machine, one session, a laptop with frequency scaling. **CI runner: not measured.**

## Results: micro (measured, ns per call, median of 5 runs)

| Mode | `await` baseline | `span()` | Metric call site | Attribute thunk calls (of 200 000) |
| --- | ---: | ---: | ---: | ---: |
| `absent` | 89 | 87 | 4 | 0 |
| `api` | 92 | 464 | 20 | 0 |
| `sdk` (10% sampling) | 92 | 1218 | 357 | 20 003 |

Per-run `span()` values were 84–89 ns (`absent`), 450–475 ns (`api`), and 1204–1237 ns (`sdk`). In `sdk` the thunk ran for the sampled 10% of root spans only; it never ran in `absent` or `api`. A first run the same day (populated Redis) measured 85 / 457 / 1220 ns per span and 4 / 20 / 364 ns per metric call site, the same within a few percent.

## Results: macro (measured, median of 5 runs)

| Mode | Uploads/s | Upload p50 | Upload p95 | Deliveries/s | Delivery p50 | Delivery p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `absent` | 65.7 | 14.89 ms | 16.97 ms | 2658 | 0.35 ms | 0.43 ms |
| `api` | 63.8 (−2.9%) | 15.38 ms | 18.12 ms | 2595 (−2.4%) | 0.36 ms | 0.44 ms |
| `sdk` | 63.2 (−3.8%) | 15.62 ms | 17.88 ms | 2485 (−6.5%) | 0.37 ms | 0.48 ms |

Per-run ranges overlap between modes: uploads 64.4–66.8/s (`absent`), 62.6–65.7/s (`api`), 61.7–65.0/s (`sdk`); deliveries 2229–2720/s (`absent`), 2543–2678/s (`api`), 2371–2599/s (`sdk`). Modes always run in the same order inside a round, so part of the difference may be ordering (thermal) bias rather than Filevora.

### Upload latency and the Redis keyspace

The first run on 2026-12-14 used the shared test Redis database, which held about 19 000 keys left by earlier test runs (BullMQ queues, `filevora:progress:*`). One 1×1 PNG upload then took about 360 ms at p50 (2.7 uploads/s in every mode), and only 20–85 ms of it was CPU. Redis `MONITOR` showed about 1500 `SCAN … MATCH filevora:usage:<scope>:<tenant>:owner:* COUNT 50` round trips per upload: `invalidateUsageCache` walks the whole database on every counted-byte mutation. Against an empty database the same upload takes about 15 ms. Telemetry made no difference in either case; the cost is the cache invalidation (`src/security/usage-cache.ts`; `src/security/delivery-cache.ts` uses the same pattern), and it grows with the size of a production Redis shared with BullMQ. It is recorded as a follow-up outside this feature.

## Interpretation

- **API not installed (`absent`).** Filevora's `span()` costs the same as the bare `await` it wraps (87 vs 89 ns); the metric call site is a property read. `@opentelemetry/api` is never loaded.
- **API without SDK (`api`).** About **0.38 µs more per span** than `absent` (464 − 87 ns) and about 16 ns per metric call site; no attribute object is built. A chunked upload opens a handful of Filevora spans and an HTTP delivery one or two, so the span cost itself is a few microseconds per request. The macro medians are 2–3% lower than `absent` (about 0.5 ms per 15 ms upload, 10 µs per delivery), inside the per-run ranges and within ±3%.
- **SDK with 10% sampling (`sdk`).** About 1.1 µs more per span (the SDK's sampler, context, and span bookkeeping; the sampled 10% also build attributes and feed the batch processor) and about 0.36 µs per metric point (the SDK aggregates every point; metrics are not sampled). On this in-memory harness, where a delivery takes 0.35 ms, that shows as about 4% on uploads and 6.5% on deliveries (about 25 µs per delivery). Export cost is not included: the exporters are no-ops, and real exporters run asynchronously in the batch processor and the periodic reader.
- **Macro harness.** Requests are in-memory `Request` objects against SQLite and an in-process S3 emulator, so the absolute numbers say nothing about production throughput, and relative costs are larger than they would be behind a real network and database.

**Bound stated in the guide:** with the API installed and no SDK, Filevora adds less than 0.5 µs per span (measured ≈ 0.38 µs) and keeps macro throughput within ±3% (measured −2.9% uploads, −2.4% deliveries, inside run-to-run noise).

## CI guard (not the measured value)

`packages/filevora/test/telemetry-overhead.test.ts` runs 200 000 `span()` calls and 200 000 metric call sites with the API installed and no SDK, in batches of 10 000, and fails when the cheapest batch averages **20 µs** per call or more in thread CPU time, or when the attribute thunk runs at all. It uses CPU time rather than wall time because the full suite runs test files in parallel: a first wall-clock version measured 7.4 µs per span inside `pnpm test` on this machine against 0.45 µs alone. In thread CPU time it measured 0.45 µs alone, about 2.2 µs with the CPU oversubscribed twice by busy loops, and 3.1 µs inside the full parallel `pnpm test` (efficiency cores and cache contention), hence a bound well above the plan's original 5 µs. The bound is about 40x the value measured alone and 6x the worst value seen under load, on purpose, so a slow shared CI runner does not flake; it catches an accidental per-call cost (attribute building, allocations, provider lookups) on the default path, not small regressions. Use the script above to measure.

## Caveats

- One laptop, one session, 5 interleaved runs per mode in a fixed order; no CI runner measured.
- Micro loops are tight and JIT-warm; real call sites run with colder caches, so per-call costs in production are somewhat higher, and still small against the work around them.
- No host instrumentation (HTTP, undici, AWS SDK) is registered in `sdk` mode; its cost belongs to the host's setup and usually exceeds Filevora's.
- Network export, exporter batching limits, and collector load are not measured.
