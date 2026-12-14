# Feature: Observability with OpenTelemetry metrics and traces (target release: Filevora 1.5.0)

You are working in the Filevora repository (`https://github.com/AlessandroCipolletti/Filevora`). Filevora is a stable 1.x library: a headless TypeScript SDK for the file lifecycle (resumable upload, S3 storage, BullMQ processing, signed delivery, descriptions, semantic search). It is in production inside Boostrad.

This feature ships in **Filevora 1.5.0**, a minor release. It builds on:

- **1.1.0**: trash and restore
- **1.2.0**: usage and per-tenant quotas
- **1.3.0**: job records and the event log
- **1.4.0**: HLS output, experimental

If any of these is missing from the branch you start from, stop and tell the maintainer.

Everything must be additive and backward compatible under `docs/stability.md`.

## Goal

Give operators visibility into what Filevora does inside their system, using the standard they already run: **OpenTelemetry**. They should be able to:

- see **traces** that follow a file from the HTTP request that created it, through the queue, into the worker (FFmpeg, Sharp, Poppler, S3, Gemini), to the webhook or event that reports the result;
- see **metrics** for upload throughput and failures, job durations and failure rates, queue depth, delivery traffic by kind, storage latency, and quota rejections;
- do this **without Filevora choosing their vendor, exporter, or SDK**, and at **zero cost** when they do not use OpenTelemetry.

Logs are out of scope for this release, except recording exceptions on spans (see "Logs"). Note this in the ADR.

## Read first

- `docs/stability.md`, `adr/0030-experimental-features.md`, and the 1.1.0–1.4.0 ADRs.
- `packages/filevora/package.json`: today the runtime dependencies are `bullmq`, `exceljs`, `ioredis`, `pdf-lib`, and `zod`; the optional dependencies are the AWS SDK, `pg`, `mysql2`, and `sharp`; the peer dependency is `react`. There is **no logger and no telemetry** anywhere in `src`.
- `packages/filevora/src/http/index.ts` and `http/route-table.ts`: every route, its `operation` name, `/content/:token`, `/public/...`, and the HLS routes from 1.4.0.
- `packages/filevora/src/server/service.ts`: upload, complete, direct upload, from-url, transform, delivery, trash, usage, jobs, and events.
- `packages/filevora/src/queue/processing-queue.ts`, `queue/job-data.ts`, `worker/*`: enqueue, the job data shape, the child-process worker (`supervisor.ts`, `child.ts`), and the `filevora worker` CLI.
- `packages/filevora/src/processors/*` (FFmpeg, Sharp, PDF tools), `storage/s3.ts`, `descriptions/gemini.ts`, `search/embed*.ts`, `webhooks/deliver.ts`, `remote/download.ts`.
- `delivery.accessLoggingEnabled` / `FILEVORA_ACCESS_LOGGING_ENABLED`: find out what it does today, and decide how it relates to the new telemetry.

## Design decisions (record them in an ADR; deviate only with a written reason)

### 1. Depend only on the OpenTelemetry API, as an optional peer

This follows the OpenTelemetry guidance for libraries:

- Use **only `@opentelemetry/api`**, declared as an **optional peer dependency** (`peerDependenciesMeta: { optional: true }`). Never depend on the SDK, exporters, or auto-instrumentations.
- When the package is **not installed**, every instrumentation call must be a no-op with no import error. Load it lazily and guard it, as the code already does for optional drivers. Add a test that runs the full suite path with the API absent.
- When the API is installed but **no SDK is registered**, the API itself is a no-op. Filevora must not add overhead beyond that.
- **Filevora never registers global providers, exporters, or propagators.** The host does, in its own bootstrap. Additionally accept explicit providers through options (`telemetry: { tracerProvider?, meterProvider? }`) for hosts that do not use the globals.
- Use one instrumentation scope: name `filevora`, version = the package version, and a schema URL if you adopt semconv.

### 2. The worker process problem

The host's OpenTelemetry SDK is initialized in the host process. Filevora's work, however, often runs elsewhere:

- **the autospawned child worker** (`processing.mode: 'worker'`, `supervisor.ts` → `child.ts`), a separate Node process that does not inherit the host's SDK setup;
- **`filevora worker`**, the standalone CLI process (`processing.mode: 'distributed'`).

Solve both and document them:

- **Standalone worker:**
  - document the standard approach, `node --import ./otel-setup.mjs ./node_modules/.bin/filevora worker` or `NODE_OPTIONS=--import=./otel-setup.mjs`;
  - add `filevora worker --telemetry-setup <module>` (and `FILEVORA_TELEMETRY_SETUP`), which imports the host's setup module before anything else;
  - ship a copy-paste example setup file in the docs: OTLP exporter, resource with `service.name`.
- **Autospawned child:** pass the same setup module to the child (via `execArgv` / `--import`). Verify that `child.ts` starts it before loading instrumented modules. Test that spans from the child reach the parent's configured exporter path, using an in-memory or file exporter set up by the test module.
- **`service.name`:** document that the host decides it, for example `my-app` for HTTP and `my-app-filevora-worker` for workers. Filevora only sets attributes on its own spans.

### 3. Trace context across the queue and to webhooks

- **At enqueue**, inject the active context (W3C `traceparent` / `tracestate`, through the registered propagator) into the job data, in an additive field such as `telemetry.carrier`. Old jobs without it must still run.
- **In the worker**, extract it and start the job span with a **span link** to the enqueuing span. Make it a child only if you decide parent-child is clearer for short jobs, and document the choice. Links are the usual choice for async messaging. Follow the messaging semantic conventions (`messaging.system = "bullmq"` or a custom value, operation `publish`/`process`), at whatever stability level the current semconv supports.
- **Retries (1.3.0)** link to the failed job's span. **Reprocess** links to the request that triggered it.
- **Outgoing webhooks** may carry `traceparent`, so the receiver can continue the trace. Make this **opt-in** (`FILEVORA_OTEL_PROPAGATE_WEBHOOKS`, default `false`), because it reveals tracing data to a third party.
- **Event log (1.3.0):** add an optional `traceId` to the stored event, if that is cheap and useful for correlating an event with its trace. It must stay additive, and stay out of the webhook body unless propagation is enabled.

### 4. Spans: what to instrument

Use the operation names that already exist in the route table, so traces and `authorize` operations share one vocabulary.

- **HTTP handler:**
  - do **not** create a second HTTP server span; the host's HTTP instrumentation already does that;
  - create an internal span per Filevora operation (`filevora.<operation>`, for example `filevora.upload.complete`), as a child of the active span;
  - set `http.route` to the Filevora route **template** on the active server span, if one exists and the API allows it, so traces never contain raw paths with tokens.
- **Upload:** create, write part (consider a span per part only when sampling allows it; at least record events), complete (assemble, sniff, checksum, scan, EXIF), direct-upload grant and completion, and URL import (download with remote host, bytes, duration).
- **Processing:** one span per job, with child spans for each step:
  - probe
  - each FFmpeg run, with the operation and preset (never the raw arguments)
  - Sharp
  - Poppler / LibreOffice
  - S3 put/get/delete, including the batched delete
  - Gemini description and embedding calls: model, latency, token counts if available; never the content
  - webhook delivery attempts
  - HLS package encode and upload (1.4.0)
- **Delivery:**
  - URL minting (`getDeliveryUrls`, proxy, ticket);
  - content serving: kind = content | proxy | public | redirect, plus `range` and bytes served.
  - **HLS segments and playlists (1.4.0) are high-volume.** By default, do not create a span per segment request (`FILEVORA_OTEL_SEGMENT_SPANS`, default `false`); count them in metrics only. Playlists may have spans.
- **Trash, purge, usage, jobs API, event polling:** a span per operation. Long-poll waits must not produce misleading 30-second "slow" spans: mark them with an attribute, or end the span when the wait starts.
- **Database:** do not duplicate the host's database driver instrumentation (pg, mysql2). Add Filevora-level spans only around meaningful units: migration, sweep, usage aggregation.
- **Errors:**
  - set the span status to error, with `error.type` = the Filevora error code (`FILE_NOT_FOUND`, `QUOTA_EXCEEDED`, …);
  - record the exception with redaction;
  - expected client errors (404, 403, 409) must not be marked as server errors on internal spans. Follow the semconv rule for 4xx.

### 5. Attributes, privacy, and cardinality (critical)

Filevora handles user files and signed credentials. Telemetry must never leak them.

- **Never record:**
  - delivery tokens (`/content/:token`, `/content/hls/:token/...`) or full URLs that contain them
  - S3 presigned URLs or object keys
  - signing, webhook, or S3 secrets, and database or Redis URLs
  - file contents, text-file bodies, descriptions, prompts
  - filenames, which often contain personal data
  - attrs values
  - IP addresses beyond what the host's HTTP instrumentation already does
- **Route the redaction through one module** (reuse `redactValue` / `redactConfig`), and write a test that runs every instrumented operation with an in-memory exporter and asserts that no seeded secret, token, filename, or key appears in any span, attribute, event, or metric.
- **Allowed span attributes** (namespaced `filevora.*`):
  - `filevora.operation`, `filevora.file.kind` (image/video/…), `filevora.preset`, `filevora.job.type`, `filevora.job.attempt`, `filevora.error.code`, `filevora.delivery.kind`, `filevora.bytes`, `filevora.duration_ms`;
  - `filevora.file.id`, `filevora.job.id`, and `filevora.tenant.id` are allowed **on spans only**, configurable: `FILEVORA_OTEL_RECORD_IDS`, default `true` for file and job ids, and `false` for the tenant id unless `FILEVORA_OTEL_RECORD_TENANT=true`, since tenant ids can be customer names.
- **Metrics attributes must stay low-cardinality.** Never put file id, job id, user id, or tenant id on a metric by default. A per-tenant metric breakdown is opt-in (`FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE`, default `false`), with a doc warning about cardinality and cost.

### 6. Metrics: the initial set

Use OpenTelemetry instruments with UCUM units (`s`, `By`, `{job}`, …), and names namespaced `filevora.*`. Proposal (refine it, but document every metric, unit, and attribute):

| Metric | Instrument | Unit | Attributes |
| --- | --- | --- | --- |
| `filevora.upload.count` | counter | `{upload}` | `upload.mode` (chunked/direct/url/text), `outcome`, `error.code` |
| `filevora.upload.size` | histogram | `By` | `upload.mode`, `file.kind` |
| `filevora.upload.duration` | histogram | `s` | `upload.mode`, `outcome` (create → complete) |
| `filevora.job.count` | counter | `{job}` | `job.type`, `outcome` (succeeded/failed/cancelled/lost), `error.code` |
| `filevora.job.duration` | histogram | `s` | `job.type`, `outcome` |
| `filevora.job.wait` | histogram | `s` | `job.type` (time queued before start) |
| `filevora.job.attempts` | histogram | `{attempt}` | `job.type` |
| `filevora.queue.depth` | observable gauge | `{job}` | `state` (waiting/active/delayed/failed), `job.type` if cheap. Observed in the worker or supervisor only, at a bounded interval |
| `filevora.processing.step.duration` | histogram | `s` | `step` (ffmpeg/sharp/poppler/soffice/gemini/embedding/s3), `outcome` |
| `filevora.delivery.count` | counter | `{request}` | `delivery.kind` (content/proxy/public/redirect/hls_playlist/hls_segment), `status_class` |
| `filevora.delivery.bytes` | counter | `By` | `delivery.kind` (proxied bytes only) |
| `filevora.storage.operation.duration` | histogram | `s` | `operation` (put/get/head/delete/list/delete_batch), `outcome` |
| `filevora.webhook.delivery.count` | counter | `{delivery}` | `outcome`, `status_class` |
| `filevora.quota.rejections` | counter | `{rejection}` | `upload.mode`, `source` (policy/config) |
| `filevora.trash.operations` | counter | `{operation}` | `operation` (trash/restore/purge/empty), `reason` |
| `filevora.events.written` | counter | `{event}` | `event.type` |

- Choose histogram bucket boundaries that fit the data: uploads and video jobs range from milliseconds to hours. Use explicit boundaries, or exponential histograms if the host enables them, and document them.
- `filevora.queue.depth` must never be collected by every HTTP process at a high rate. Collect it in one place (worker or supervisor) and document where.

### 7. Logs

There is no logging framework in Filevora, and this release does not add one. Exceptions are recorded on spans (redacted). Note in the ADR whether a future minor should add an optional `logger` option (pino-compatible) or OpenTelemetry Logs bridge, and why it was deferred.

### 8. Performance

- With the API absent, or present without an SDK, the overhead must be negligible. Add a micro-benchmark to `docs/benchmarks/` (upload + image preset, and delivery requests) comparing no telemetry, API without SDK, and SDK with an in-memory exporter. Document the numbers.
- Avoid creating attribute objects or doing expensive work when the span is not recording (`span.isRecording()`).
- Never block the request or the job on telemetry, and never let a telemetry exception break an operation. Wrap and swallow, with a test.

### 9. Stability status: ship as `experimental`

Metric names, units, attributes, and span names become a contract that dashboards and alerts depend on. OpenTelemetry semantic conventions are also still evolving in some areas (messaging). Ship `observability` with status **`experimental`** in 1.5.0 (ADR 0030 mechanism), and write the promotion criteria in the ADR. Once promoted, renaming a metric or attribute is a breaking change under `docs/stability.md`. Say so in the stability doc.

## Public API (all additive, experimental)

- **Config option** `telemetry`:

  ```ts
  telemetry?: {
    enabled?: boolean;            // default true: uses providers if present, no-op otherwise
    tracerProvider?: TracerProvider;
    meterProvider?: MeterProvider;
    recordIds?: boolean;          // default true (file/job ids on spans)
    recordTenant?: boolean;       // default false
    metricTenantAttribute?: boolean; // default false
    segmentSpans?: boolean;       // default false (1.4.0 HLS segments)
    propagateWebhooks?: boolean;  // default false
  }
  ```

  Each field has an env var (`FILEVORA_OTEL_*`), except the providers.
- **CLI:** `filevora worker --telemetry-setup <module>`, `FILEVORA_TELEMETRY_SETUP`.
- **`filevora doctor`** reports:
  - whether `@opentelemetry/api` is installed, and its version
  - whether a tracer and meter provider are registered (not the no-op)
  - the effective privacy flags
  - for the worker, whether the setup module is configured
  - a warning when telemetry is enabled in the HTTP process but the worker has no setup, because traces will break at the queue
- **`filevora/testing`:** add `captureTelemetry()`, which installs in-memory span and metric exporters for the duration of a test and returns helpers to read them. This lets hosts assert their own integration. It needs the SDK only as a dev dependency of the test, not of the package. Document how to install it.
- **Manifest catalog:** a generated list of span names, metric names, units, and attributes, so `filevora manifest --json` and the docs list them from one source of truth.

## Configuration (additive, `FILEVORA_*` naming)

| Option | Env var | Default |
| --- | --- | --- |
| `telemetry.enabled` | `FILEVORA_OTEL_ENABLED` | `true` (no-op without a provider) |
| `telemetry.recordIds` | `FILEVORA_OTEL_RECORD_IDS` | `true` |
| `telemetry.recordTenant` | `FILEVORA_OTEL_RECORD_TENANT` | `false` |
| `telemetry.metricTenantAttribute` | `FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE` | `false` |
| `telemetry.segmentSpans` | `FILEVORA_OTEL_SEGMENT_SPANS` | `false` |
| `telemetry.propagateWebhooks` | `FILEVORA_OTEL_PROPAGATE_WEBHOOKS` | `false` |
| (worker) setup module | `FILEVORA_TELEMETRY_SETUP` | unset |

Update the Zod schema, the env mapping, `schemas/config.schema.json`, `docs/configuration.md`, `.env.example`, the init templates, and the safe-defaults table in `docs/stability.md`. Every privacy-sensitive flag defaults to the private choice.

## Documentation

- **`docs/observability.md`**, covering:
  - the library-vs-host responsibility (Filevora emits; you install the SDK and exporter)
  - setup for the HTTP process, the standalone worker, and the autospawned child, with a copy-paste `otel-setup.mjs` using OTLP
  - how a trace flows from request → queue → worker → webhook, with an example trace tree
  - the full span and metric catalog (generated)
  - privacy rules and the flags
  - cardinality guidance
  - **redacting tokens in the host's own HTTP instrumentation.** `/content/:token` and HLS paths contain credentials, and generic HTTP instrumentation records `url.path`. Show how to configure the common Node HTTP instrumentation hooks to redact them, and explain that Filevora sets `http.route` to the template when possible
  - sampling advice: HLS segments, delivery volume
  - example alerts: job failure rate, queue depth growth, quota rejections, webhook failures
  - optionally a Grafana dashboard JSON in `docs/observability/`, built only from documented metric names
- **`docs/agents/observability.md`**: the short agent version.
- **Skill:** add a need → feature row: "monitoring / tracing / metrics" → OpenTelemetry API peer + host SDK, experimental. Add a stop condition: never install or configure an OpenTelemetry SDK or exporter inside the library code or on Filevora's behalf. That belongs in the host bootstrap, after asking the user which backend they use.
- **Other docs:**
  - README feature list (experimental)
  - `llms.txt` and `llms-full.txt`
  - `docs/compatibility.md` (supported `@opentelemetry/api` range)
  - `docs/agents/production-checklist.md` (worker setup, privacy flags, alerts)
  - `docs/stability.md` (telemetry names become a contract once promoted)
  - the reference pages
- **Manifest:**
  - add `observability` with status `experimental`
  - add `observability` to `filevora.integration.json` and to the mapping
  - regenerate with `pnpm manifest`
- **ADR** (next free number): every decision above, plus the rejected alternatives:
  - depending on the SDK
  - auto-registering providers
  - a custom metrics hook instead of OpenTelemetry
  - Prometheus-only
  - per-segment spans by default
  - tenant ids on metrics by default
- **`CHANGELOG.md`, `Unreleased` (to be released as 1.5.0):**
  - Added (experimental): OpenTelemetry traces and metrics, the worker telemetry setup, `captureTelemetry`
  - Changed: none

## Tests

Use the in-memory exporters from the OpenTelemetry SDK as **dev dependencies** only. Name files by topic (`telemetry-traces.test.ts`, `telemetry-metrics.test.ts`, `telemetry-privacy.test.ts`, `telemetry-worker.test.ts`, …). Cover at least:

1. With `@opentelemetry/api` absent (simulate it by blocking resolution in a child process), every main flow works, and nothing throws.
2. With the API and no SDK, everything works, and the benchmark overhead stays within the documented bound.
3. With the SDK, an upload of an image through the HTTP handler produces the documented spans. The job span in the worker **links** to the enqueue span, across the real BullMQ queue.
4. The same with the autospawned child worker and with the standalone `filevora worker --telemetry-setup`.
5. A failed job (fake missing FFmpeg) has error status and `error.type` = the error code, and the metrics count the failure with the code.
6. Retry (1.3.0) links to the failed job's span.
7. Webhook propagation: no `traceparent` header by default; present when enabled.
8. **Privacy:** seed secrets, tokens, filenames, S3 keys, attrs values, text bodies, and descriptions. Run every instrumented flow (upload, direct, URL import, transform, delivery of every kind including HLS, trash, usage, jobs, events). Assert that none of them appears anywhere in the exported spans, events, attributes, or metrics.
9. Cardinality: metric data points never carry file, job, user, or tenant ids by default. With the opt-in, the tenant attribute appears.
10. HLS segment requests produce metric counts but no spans by default. With `segmentSpans`, spans appear.
11. Long-poll event requests do not produce misleading long "server work" spans, as documented.
12. A telemetry failure (a provider that throws) never breaks an operation.
13. `filevora doctor` reports the API presence, registered providers, the flags, and the worker setup warning correctly.
14. The manifest catalog of spans and metrics matches what the code emits: a test collects the emitted names and compares them with the catalog.
15. The doc-honesty tests pass, including the experimental labels and every documented metric and env var.

## Ground rules

- Additive only. No renames or removals. No change to existing behavior, defaults, routes, payloads, or error codes.
- No new required runtime dependency. `@opentelemetry/api` is an optional peer. SDK packages are dev dependencies only.
- Never publish. Never run `pnpm release`. Do not change the package version. The maintainer releases 1.5.0.
- Edit `capabilities.hand.json` and regenerate. Never edit generated files by hand.
- `pnpm run ci`, `pnpm test` (with `REDIS_URL`), `pnpm test:docker`, and `pnpm run recipes` must pass. Make sure knip accepts the optional peer.
- Commit in logical steps, in this order:
  1. the telemetry module (lazy API loading, providers, redaction, no-op paths)
  2. HTTP and service spans
  3. queue propagation and worker spans, including the child process and CLI setup
  4. processing, storage, AI, and webhook spans
  5. metrics
  6. doctor, testing helper, manifest catalog
  7. docs, dashboard, skill, benchmark
  8. CHANGELOG

## Final report

At the end, report:

- what changed, per commit
- the final span and metric catalog
- the benchmark numbers for the three modes
- how the worker setup works in each processing mode
- every deviation from this prompt and why
- open questions for the maintainer, for example: should a logger option come next, and what criteria will promote observability out of `experimental`?
