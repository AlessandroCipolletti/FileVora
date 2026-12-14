# ADR 0037: Experimental OpenTelemetry observability

Status: Accepted (experimental)  
Date: 2026-12-14  
Related: [ADR 0023](0023-stored-s3-redis.md), [ADR 0030](0030-experimental-features.md), [ADR 0032](0032-stability-policy.md), [ADR 0035](0035-jobs-and-event-log.md), [ADR 0036](0036-hls-output.md)

## Context

Operators run Filevora inside their own applications and want to see it with the OpenTelemetry stack they already run: a trace that follows a file from the HTTP request, through the BullMQ queue, into the worker (FFmpeg, Sharp, Poppler, LibreOffice, S3, Gemini), to the webhook or event that reports the result; and metrics for uploads, jobs, queue depth, delivery, storage latency, and quota rejections.

Before 1.5.0 Filevora had no telemetry and no logger. Worker write failures surface through `process.emitWarning`. `delivery.accessLoggingEnabled` exists in the configuration but no code reads it.

Constraints:

- 1.5.0 is an additive minor under [ADR 0032](0032-stability-policy.md): no renamed or removed option, route, payload field, error code, or job `schemaVersion`, and no database migration.
- Filevora is a library. It must not choose the vendor, the exporter, or the SDK, and it must cost nothing when the host does not use OpenTelemetry.
- Filevora handles user files and signed credentials. Delivery tokens live in URL paths (`/content/:token`, `/content/hls/:token/...`), object keys contain tenant hashes and file ids, and filenames often hold personal data. Telemetry must never leak them.
- Jobs often run in another process: the autospawned child worker ([ADR 0023](0023-stored-s3-redis.md)) or `filevora worker`. Neither inherits the host's SDK setup.
- OpenTelemetry semantic conventions for messaging and GenAI are still in development.

## Decision

The feature id is `observability`, status **experimental** ([ADR 0030](0030-experimental-features.md)). The user guide is [docs/observability.md](../docs/observability.md), the agent guide [docs/agents/observability.md](../docs/agents/observability.md), the generated catalog [docs/reference/telemetry.md](../docs/reference/telemetry.md).

### D1. API only, as an optional peer

Filevora depends on `@opentelemetry/api` `^1.9.0` as an **optional peer dependency** (and a devDependency for its own tests). It never depends on an SDK, an exporter, or an auto-instrumentation. API 1.9 has the stable metrics API, histogram bucket advice (`advice.explicitBucketBoundaries`), links at span start, and `Symbol.for`-based globals shared between copies of the API.

### D2. Synchronous lazy load

`src/telemetry/api.ts` resolves the API once with `createRequire(import.meta.url)('@opentelemetry/api')` inside `try`/`catch` and caches the module or `null`. Instrumentation is needed from synchronous code (response construction, metric increments), so a dynamic `import()` does not fit. The API's CJS and ESM builds share state through `globalThis`, so the host's ESM copy and Filevora's CJS copy see the same providers and context. With `telemetry.enabled: false` the API is never loaded. Absence is tested with a preload that blocks resolution of `@opentelemetry/*` for both `require` and `import`.

### D3. Structural public types

The published declarations never reference `@opentelemetry/api`, because it is optional. `TelemetryTracerProvider` and `TelemetryMeterProvider` are structural (`getTracer(name, version?, options?)`, `getMeter(...)`); real providers satisfy them. A test fails if any public `.d.ts` reaches `@opentelemetry/*`.

### D4. One handle per resolved configuration, carried in the context

`telemetryFor(config)` returns one handle per resolved configuration object, or a constant no-op handle when the API is absent or telemetry is disabled. Every span Filevora starts carries the handle in the OpenTelemetry context, so deep helpers (FFmpeg, S3, Gemini, Sharp) find it without a signature change. Outside any Filevora span those helpers record nothing.

### D5. Instrumentation points

The HTTP handler (operation spans and `http.route`), service methods (operation spans), the queue (enqueue and process spans), processors (`ffprobe`, FFmpeg, Sharp, `pdftoppm`, `soffice`), the S3 driver created by `createS3Storage` (wherever it is created), Gemini descriptions and embeddings, webhook POSTs, remote URL import downloads, migrations, retention sweeps, expired-trash purges, job reconciliation, and usage aggregation. Database driver calls are not instrumented: the host's `pg` / `mysql2` instrumentation does that. Custom `StorageDriver` implementations are not wrapped.

### D6. Trace context in job data

Job data gains an optional top-level field `telemetry: { carrier?, links? }`, outside `payload`, so job descriptors, the jobs API, events, and webhooks never show it. The carrier holds only W3C `traceparent` and `tracestate` (at most 512 characters): baggage and vendor headers that a registered propagator adds are dropped, because the carrier is stored in Redis. When the registered propagator writes nothing (explicit providers without a global propagator), Filevora writes the `traceparent` itself. `schemaVersion` stays `1`. With telemetry off the job data is byte-identical to 1.4. Old jobs without the field run unlinked; 1.4.x workers ignore the field (they only check `schemaVersion`).

### D7. Links across the queue, not parents

`filevora.job.process` (CONSUMER) starts a **new trace** linked to the `filevora.job.enqueue` span (PRODUCER), link attribute `filevora.link.type = enqueue`. Jobs can run hours later and be retried; a parent-child tree would hold traces open and mix retries into one request trace. In `processing.mode: 'sync'` the job runs inside the request, so its span is a **child** of the request span, with no enqueue span and no `messaging.*` attributes.

Retries link to the failed attempt (`retry_of`). When a queued attempt fails and its span is sampled, the worker stores its `traceparent` in Redis under `filevora:otel:job:{queueName}:{jobId}` with a TTL of `jobs.failedRetentionDays`. The write does not delay the failure; `runWorker`'s stop flushes pending writes (1 s cap). `retryJob` reads the key (500 ms cap) and adds the link. A later failed attempt overwrites it. Missing key (unsampled, expired, Redis down, sync mode) means no retry link. Rejected: a database column (a migration for an experimental feature) and BullMQ `job.updateData` (BullMQ entries expire and BullMQ is not the history source).

### D8. Span names and nesting

Operation spans are `filevora.<operation>` with the route table's operation vocabulary, kind INTERNAL, children of the active span. The HTTP handler adds `filevora.route` (the route name, which disambiguates operations shared by several routes). A service method called while a Filevora operation span is active reuses it instead of nesting, so HTTP and direct SDK calls both give one span per operation. Internal callers use private implementations, so internal reads do not open spans. An ended span is never reused.

Deviation: token-authenticated serving (`/content/:token`, `/public/...`, HLS) uses `filevora.delivery.serve` instead of the route table's `delivery.sign`, because those routes serve bytes; `filevora.operation` still says `delivery.sign`. `getJob` uses `filevora.jobs.read`, as its route does.

Filevora never creates a second HTTP server span. It sets `http.route` (the template, for example `/api/files/content/:token`) on the active span only when that span is a SERVER span. A framework's own INTERNAL span is left alone.

### D9. Worker setup module

`telemetry.setupModule` / `FILEVORA_TELEMETRY_SETUP` / `filevora worker --telemetry-setup <module>` name the host's setup module: a path relative to the working directory, an absolute path, or a `file:` URL. Package names are not accepted in 1.5.0.

- **CLI:** `bin/filevora.js` imports the module before the CLI graph (ioredis, pg, BullMQ) loads, and only for `worker`. Only the flag or the env var trigger it; `FILEVORA_OTEL_ENABLED` and a `--config` file's `telemetry.setupModule` do not. A missing, throwing, or never-settling (30 s) module exits 1; the message names the file by basename only. The standard alternatives `node --import ./otel-setup.mjs` and `NODE_OPTIONS=--import=./otel-setup.mjs` work too.
- **Autospawned child:** spawned with `--import <file URL>` when telemetry is enabled and a setup module is set; otherwise the spawn arguments are unchanged. `NODE_OPTIONS` is inherited anyway, so a host that sets both loads the SDK twice (the doctor warns). A setup that cannot be resolved spawns the child without it and emits a `FILEVORA_TELEMETRY_SETUP` process warning; a child that exits non-zero within 10 s of a spawn with a setup emits a second warning. Explicit providers are never forwarded to the child.
- **Flush:** before exit the child and the CLI worker call `forceFlush()` on the global providers (2 s cap). Filevora never shuts providers down. The CLI worker stops gracefully on `SIGTERM`/`SIGINT` (finish the active job, close queues, flush, exit 0; a second signal exits at once).
- `service.name` and every resource attribute are the host's choice.

### D10. Webhook trace headers are opt-in

`telemetry.propagateWebhooks` (default `false`) adds `traceparent` / `tracestate` from the `filevora.webhook.deliver` span to webhook requests. Never baggage. The signature (over `timestamp.body`) and the body are unchanged.

### D11. No `traceId` column on events (deferred)

Storing a trace id on `filevora_events` needs a migration in three databases, or a payload field that would leak into the events API and webhook bodies. Instead every event-log write adds a span event `filevora.event.written` (`filevora.event.type`, `filevora.event.id` when `recordIds`) to the active span, so a trace backend finds the trace of an event id. A write inside a transaction that later rolls back still leaves its span event (and its `filevora.events.written` count). A column is a promotion follow-up.

### D12. `delivery.accessLoggingEnabled` is not repurposed

The stable flag stays dormant: it emits nothing and telemetry does not read it. Delivery visibility comes from `filevora.delivery.serve` spans and `filevora.delivery.*` metrics. Changing a stable flag's meaning would be a behaviour change; a later minor may deprecate it.

### D13. Long polls and streams

`GET /events?wait=N`: the `filevora.events.read` span covers the first query and ends when the wait starts (`filevora.events.long_poll`, `filevora.events.wait_ms`). A re-query that returns events (or fails) records a short sibling `filevora.events.read` span. Server-sent event streams (`/events/stream`, progress) get one setup span (`filevora.events.stream`, `filevora.job.read`); inner polling runs with Filevora spans suppressed, so a connected stream never emits a span per poll. `watchEvents` and `watchProgress` follow the same rule. The host's server span still lasts as long as the connection.

### D14. HLS volume

Segment and init requests get no span unless `telemetry.segmentSpans` is on; they are always counted in `filevora.delivery.count` (`hls_segment`). Playlists get `filevora.delivery.serve` spans. In the worker, segment uploads open no storage spans; `filevora.hls.upload` carries the counts and `filevora.storage.operation.duration` still records each PUT.

### D15. Errors

A `FileSdkError` with an HTTP status below 500 (404, 403, 409, 413, 422, 429, ...) leaves the span status UNSET and sets `error.type` and `filevora.error.code`: a client error is not a server error. Status 500 and above, non-SDK errors (`error.type = _OTHER`), and every failed job attempt set status ERROR. `CANCELLED` leaves the status UNSET with `filevora.outcome = cancelled`. Exceptions are recorded with the error code as name and the **catalog** message (`redacted` for unknown errors), never the dynamic message or stack, which can contain filenames, object keys, or stderr.

### D16. Experimental names, no schema URL

Scope name `filevora`, version = the package version. Attributes are mostly `filevora.*`, plus a few semantic-convention keys (`http.route`, `error.type`, `server.address`, `http.response.status_code`, `messaging.*`, `gen_ai.*`), several of which are still in development upstream. No schema URL in 1.5.0. Every span, span event, metric, and attribute is declared in `src/telemetry/catalog.ts`, published in `filevora manifest --json` (`catalog.telemetry`) and [docs/reference/telemetry.md](../docs/reference/telemetry.md); tests fail when the code emits a name outside it. Attribute values pass per-key shape checks (id, code, enum, preset, hostname, tenant patterns); a value that fails them, or that `redactString` would change, is dropped rather than rewritten.

### D17. Metric collection

Instruments are created lazily per handle with UCUM units and explicit bucket advice (seconds from 5 ms to 4 h for durations, 1 ms to 60 s for storage, 1 KiB to 10 GiB for sizes). A meter provider is a no-op when its meter is the API's no-op meter (or its class name starts with `Noop`); the handle skips that provider object until a different one is registered, so a host that registers its SDK after `createFiles` gets metrics on the next call. Call sites check this before building attribute objects. `filevora.queue.depth` is an observable gauge registered only by worker processes (CLI worker and autospawned child, through `runWorker`), only when a meter provider is registered at worker start, and refreshed at most every 15 s; several workers report the same queue, so dashboards aggregate with `max`. HTTP processes never read the queue. Ids are never metric attributes; the tenant id needs `metricTenantAttribute`.

### D18. Delivery kinds and bytes

`content` (`/content/:token` attachment URLs and download tickets), `proxy` (`/content/:token` inline, from `signProxyUrl`), `public` (`/public/:fileId/:version`), `redirect` (the 302 from `/public/{id}/hls`), `hls_playlist`, `hls_segment` (segments and init files). `filevora.delivery.count` and `filevora.delivery.bytes` are recorded in the HTTP handler only, so direct SDK `open*` calls do not count. Bytes are the `Content-Length` of 200 and 206 responses: an aborted download counts in full, a 302 counts nothing. Response streams are never wrapped. For the same reason the S3 `get` span ends at the first byte.

### D19. Logs deferred

No logger and no OpenTelemetry Logs bridge in 1.5.0. Exceptions are recorded on spans (D15); worker warnings stay `process.emitWarning`. A later minor may add an optional pino-compatible `logger` option or a Logs bridge once span and metric names are promoted. Reasons: one experimental surface at a time, no logging dependency, and the Logs bridge API is younger than traces and metrics.

### Testing helper, doctor, manifest

- `captureTelemetry()` in `filevora/testing` records spans and metrics in memory for the host's own tests. It resolves the SDK from `resolveFrom`, then the working directory, then Filevora's location (SDK 3.x `@opentelemetry/sdk-trace` or 2.x `sdk-trace-base`), installs a context manager only when none propagates, and registers globals only with `{ global: true }`. It is the only place Filevora may install a context manager or globals, and `stop()` restores them.
- `filevora doctor` adds four non-required checks: `otel-api`, `otel-providers`, `otel-privacy`, `otel-worker-setup` (codes `DOCTOR_OTEL_API`, `DOCTOR_OTEL_PROVIDERS`, `DOCTOR_OTEL_WORKER_SETUP`, `DOCTOR_OTEL_SETUP_MODULE`, `DOCTOR_OTEL_DOUBLE_SETUP`). They never change `ok` or the exit code.

## Rejected alternatives

- **Depending on the SDK, exporters, or auto-instrumentations.** It chooses the vendor for the host, adds weight to every install, and conflicts with the host's own SDK version.
- **Auto-registering providers.** Registration is global and process-wide; a library that registers would fight the host's bootstrap and duplicate exports.
- **A custom metrics hook instead of OpenTelemetry.** Every host would write an adapter; OpenTelemetry is already the common interface.
- **Prometheus only.** Ties Filevora to one backend and gives no traces.
- **Per-segment spans by default.** A viewer issues one request per segment; a 2-hour video is thousands of spans per view.
- **Tenant ids on metrics by default.** Unbounded cardinality and cost; tenant ids can be customer names.
- **A database column for the event `traceId` in 1.5.0.** See D11.
- **Parent-child across the queue.** See D7.
- **Wrapping response streams to count bytes.** An abandoned stream would leave spans open and an extra listener changes error behaviour; `Content-Length` is enough.

## Consequences

- A host gets spans and metrics by installing `@opentelemetry/api` and registering its SDK; without them nothing changes. With the API installed and no SDK, `GET /health` reports `otel-providers` as `warn` by default (`telemetry.enabled` defaults to `true`); hosts that do not want telemetry set `FILEVORA_OTEL_ENABLED=false`.
- Worker processes need their own SDK setup (`--telemetry-setup`, `FILEVORA_TELEMETRY_SETUP`, or `NODE_OPTIONS`); without it traces stop at the queue. A running worker keeps the setup it started with.
- The host's own HTTP, undici, AWS SDK, and Redis instrumentations can still record tokens, object keys, and URLs. Filevora cannot prevent that; the guide shows how to redact them.
- `filevora.processing.step.duration{step=s3}` and `filevora.storage.operation.duration` both record S3 calls; dashboards must not add them.
- The retention scheduler keeps one job in `delayed`, and its jobs run with tenant `system`, which shows up when tenant attributes are on.
- Delivery metrics cover the HTTP handler only.

## Promotion criteria (experimental → tested)

`observability` moves to `tested` in a later minor when all of these hold:

1. One production deployment runs it for at least two minors with the dashboard and alerts unchanged.
2. The messaging and GenAI semantic conventions used here reach `stable`, or Filevora replaces those keys with its own `filevora.*` names.
3. No span, metric, or attribute rename for two minors.
4. A schema URL is adopted.
5. The overhead benchmark bound holds on CI runners.
6. The event-log trace correlation decision (D11) is made.

After promotion, renaming or removing a span name, metric name, unit, or attribute is a breaking change under [docs/stability.md](../docs/stability.md). Promotion follows ADR 0030: update `capabilities.hand.json`, drop the experimental markers and the allowlist entry, run `pnpm manifest`, and record it in the CHANGELOG.

## Open questions

1. Next logging step: an optional pino-compatible `logger` option or an OpenTelemetry Logs bridge (D19)?
2. Are the promotion criteria above acceptable, and who owns the production dashboard evidence?
3. Add the event-log `traceId` column (D11) in the release that promotes observability?
4. Deprecate `delivery.accessLoggingEnabled` (D12) in a later minor?
5. Should `filevora.delivery.serve` replace `delivery.sign` in the route table's authorize vocabulary later? That would be a breaking `authorize` change and is not proposed now.
