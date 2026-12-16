# Observability with OpenTelemetry (experimental)

Filevora 1.5.0 emits OpenTelemetry **traces and metrics** for uploads, processing jobs, delivery, storage, webhooks, quotas, trash, and the event log. The feature id is `observability` and it is **experimental** ([ADR 0030](../adr/0030-experimental-features.md)): span names, metric names, units, attributes, and the `telemetry.*` options may change in a minor release until it is promoted. The promotion criteria and every design decision are in [ADR 0037](../adr/0037-observability-opentelemetry.md). After promotion, renaming or removing a span, metric, unit, or attribute is a breaking change ([docs/stability.md](stability.md)).

Short agent version: [docs/agents/observability.md](agents/observability.md). Generated catalog of every span, metric, and attribute: [docs/reference/telemetry.md](reference/telemetry.md).

## Contents

- [Who does what](#who-does-what)
- [Install](#install)
- [Host setup](#host-setup)
- [Worker setup](#worker-setup)
- [Verify](#verify)
- [Trace model](#trace-model)
- [Spans](#spans)
- [Metrics](#metrics)
- [MCP](#mcp)
- [Dashboards and alerts](#dashboards-and-alerts)
- [Privacy](#privacy)
- [Redacting the host's own instrumentation](#redacting-the-hosts-own-instrumentation)
- [Cardinality and cost](#cardinality-and-cost)
- [Sampling](#sampling)
- [Overhead](#overhead)
- [Configuration](#configuration)
- [Not instrumented](#not-instrumented)
- [Troubleshooting](#troubleshooting)

## Who does what

| Filevora | Your application (the host) |
| --- | --- |
| Uses only `@opentelemetry/api`, an **optional peer dependency** (`^1.9.0`). | Installs `@opentelemetry/api`, an SDK, and an exporter. |
| Creates spans and records metrics with the instrumentation scope `filevora` (version = the package version). | Registers the tracer provider, meter provider, propagator, and context manager (the Node SDK does all four). |
| Never registers providers, exporters, propagators, or context managers. Never sets `service.name` or any resource attribute. | Chooses `service.name`, the backend, sampling, and the export interval. |
| Never records tokens, object keys, filenames, secrets, or file contents ([Privacy](#privacy)). | Redacts its **own** HTTP, fetch, AWS SDK, and Redis instrumentations ([below](#redacting-the-hosts-own-instrumentation)). |
| Loads the setup module in worker processes when told to. | Writes that setup module and tells the worker about it ([Worker setup](#worker-setup)). |

Without `@opentelemetry/api` installed every Filevora telemetry call is a constant no-op and nothing is imported. With the API but no SDK, the API's own no-op runs and Filevora builds no attribute objects for metrics. With `FILEVORA_OTEL_ENABLED=false` Filevora never loads the API at all. A throwing provider, exporter, processor, or propagator never changes the result of an upload, job, or request.

## Install

```bash
pnpm add @opentelemetry/api
# plus the SDK and the exporters your backend needs, for example:
pnpm add @opentelemetry/sdk-node @opentelemetry/sdk-metrics \
  @opentelemetry/exporter-trace-otlp-http @opentelemetry/exporter-metrics-otlp-http
```

Filevora installs none of these and downloads nothing. The version of `@opentelemetry/api` must be `>=1.9.0 <2`; the SDK version is your choice ([docs/compatibility.md](compatibility.md#opentelemetry-experimental)).

## Host setup

### Setup module (copy-paste)

One module registers the SDK before your application (and Filevora) loads. The same file serves the HTTP process and the workers.

```js
// otel-setup.mjs (example: verify the option names against your SDK version)
import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';

// service.name comes from OTEL_SERVICE_NAME, the endpoint from OTEL_EXPORTER_OTLP_ENDPOINT,
// sampling from OTEL_TRACES_SAMPLER / OTEL_TRACES_SAMPLER_ARG.
export const sdk = new NodeSDK({
  traceExporter: new OTLPTraceExporter(),
  metricReaders: [
    new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter(),
      exportIntervalMillis: 60_000,
    }),
  ],
});
sdk.start();
```

```bash
OTEL_SERVICE_NAME=my-app \
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 \
OTEL_TRACES_SAMPLER=parentbased_traceidratio OTEL_TRACES_SAMPLER_ARG=0.1 \
node --import ./otel-setup.mjs server.js
```

- Checked by hand (not in CI) with `@opentelemetry/sdk-node` 0.302, `@opentelemetry/sdk-metrics` 3.1, the OTLP HTTP exporters 0.302, and `@opentelemetry/api` 1.10, against a real upload with an autospawned worker and with a `filevora worker` process: spans and metrics from both processes reached the collector, and the worker's job span linked to the request trace.
- `metricReaders` (an array) exists since `@opentelemetry/sdk-node` 0.204. Releases before it take a single `metricReader`; current releases **silently ignore** `metricReader` and fall back to `OTEL_METRICS_EXPORTER`, so the reader above would never run.
- `NodeSDK` registers the tracer and meter providers, the W3C propagator, and an `AsyncLocalStorage` context manager, which Filevora needs for parent/child spans across `await`.
- Add instrumentations (`@opentelemetry/auto-instrumentations-node` or single packages) in the same file, and read [Redacting the host's own instrumentation](#redacting-the-hosts-own-instrumentation) before you turn on HTTP, fetch, AWS SDK, or Redis instrumentation.
- In the HTTP process, call `sdk.shutdown()` from your own shutdown path so the last batch is exported (`import { sdk } from './otel-setup.mjs'` in the app returns the instance `--import` already started: an ES module is evaluated once per URL). Do not add a `SIGTERM` handler to the setup module for workers: the worker flushes on its own ([Worker setup](#worker-setup)).

### Plain Node, Express, Fastify, Hono

Same pattern for every framework: `node --import ./otel-setup.mjs <entry>`. `filevora/express`, `filevora/fastify`, `filevora/hono`, and `handleNodeRequest` all wrap the same `createFilesHandler`, so the spans are the same.

Filevora never creates a second HTTP server span. Inside the handler it sets `http.route` to the route **template** (for example `/api/files/content/:token`) on the active span, **only when that span is a SERVER span**. Framework instrumentations (Express, Fastify) often make their own INTERNAL span the active one; then the server span keeps the route the framework recorded (for example the mount pattern), and the Filevora operation span carries `filevora.route`. Either way, the raw path with a token is still in the host's `url.path` / `http.target` unless you redact it.

### Next.js

Next.js loads `instrumentation.ts` before the application. Register the SDK there for the Node.js runtime only:

```ts
// instrumentation.ts (project root or src/)
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./otel-setup.mjs');
  }
}
```

`@vercel/otel` (`registerOTel({ serviceName: 'my-app' })`) works as well: Filevora only needs registered global providers. It registers a meter provider only when you pass `metricReaders` (or `views`; checked in `@vercel/otel` 2.3); without one Filevora records no metrics and `otel-providers` warns `meter: none`. If Filevora autospawns its worker from the Next.js server (`processing.mode: 'worker'`), set `FILEVORA_TELEMETRY_SETUP=./otel-setup.mjs` too ([Autospawned child](#autospawned-child)).

### Explicit providers

Hosts that do not register global providers can pass them:

```ts
import { createFiles } from 'filevora/server';

const files = createFiles({
  telemetry: { tracerProvider, meterProvider },
});
```

- A context manager must still be registered (`context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())`), or spans lose their parents across `await`.
- Without a global propagator, Filevora writes the W3C `traceparent` into job data itself, so the queue link still works.
- Explicit providers are code-only. They are never forwarded to the autospawned worker (a function cannot cross a process boundary) and `redactConfig` prints them as `[provider]`. The worker needs its own [setup module](#worker-setup).

## Worker setup

Processing jobs usually run in another Node process. That process does not inherit the SDK registered in your HTTP process. **Without a setup in the worker, traces stop at the queue** and there are no job, processing, storage, or webhook metrics.

| Where jobs run | `processing.mode` | What to do |
| --- | --- | --- |
| Inside the request (tests, local evaluation) | `sync` | Nothing: the job span is a child of the request span. |
| Child process spawned by Filevora | `worker` | `telemetry.setupModule` or `FILEVORA_TELEMETRY_SETUP` ([below](#autospawned-child)). |
| `filevora worker` processes | `distributed` (PostgreSQL or MySQL metadata), or `worker` with autospawn off (`processing.spawn: 'never'`, `FILEVORA_WORKER_AUTOSPAWN=false`) | `--telemetry-setup` or `FILEVORA_TELEMETRY_SETUP` ([below](#standalone-filevora-worker)). |

### Standalone `filevora worker`

Any one of these:

```bash
OTEL_SERVICE_NAME=my-app-filevora-worker npx filevora worker --telemetry-setup ./otel-setup.mjs
OTEL_SERVICE_NAME=my-app-filevora-worker FILEVORA_TELEMETRY_SETUP=./otel-setup.mjs npx filevora worker
OTEL_SERVICE_NAME=my-app-filevora-worker node --import ./otel-setup.mjs ./node_modules/filevora/bin/filevora.js worker
OTEL_SERVICE_NAME=my-app-filevora-worker NODE_OPTIONS=--import=./otel-setup.mjs npx filevora worker
```

- `--telemetry-setup` and `FILEVORA_TELEMETRY_SETUP` take a path relative to the working directory, an absolute path, or a `file:` URL. Package names are not accepted. The flag wins over the variable.
- The module is imported **before** the CLI loads ioredis, pg, or BullMQ, so instrumentations that patch them work.
- Only the flag and the variable trigger the import. `FILEVORA_OTEL_ENABLED` and the `telemetry.setupModule` of a `--config` file are not read for it.
- A missing, throwing, or never-settling (30 s) module exits 1 and never starts a worker without it. The error names the module by file name only, never the directory.
- Before exit the worker calls `forceFlush()` on the global providers (2 s cap). Filevora never calls `shutdown()` on your providers.
- `SIGTERM` / `SIGINT` stop the worker gracefully: the active job finishes, the queues close, telemetry is flushed, and the process exits 0. A second signal exits at once. In Kubernetes set `terminationGracePeriodSeconds` above your longest job (long FFmpeg and HLS encodes), or the kubelet's `SIGKILL` drops the job and its spans.

### Autospawned child

```bash
FILEVORA_TELEMETRY_SETUP=./otel-setup.mjs
```

or `createFiles({ telemetry: { setupModule: './otel-setup.mjs' } })`. When telemetry is enabled and a setup module is set, Filevora resolves it against the parent's working directory and spawns the child with `node --import <file URL>`. Without a setup module the spawn arguments are unchanged.

- A setup module that cannot be resolved: the child starts without it and the parent emits a process warning with code `FILEVORA_TELEMETRY_SETUP` (once per process).
- A child that exits with a non-zero code within 10 s of a spawn with a setup module: a second `FILEVORA_TELEMETRY_SETUP` warning. A throwing setup module stops `node --import` before the worker starts, and the child's stderr is not shown; run `node --import ./otel-setup.mjs -e 0` to see the error.
- The child flushes its providers before it exits (2 s cap).
- The child inherits `NODE_OPTIONS`. **Do not configure both** `NODE_OPTIONS=--import=...` and `FILEVORA_TELEMETRY_SETUP`: the SDK would start twice in the child. `filevora doctor` warns `DOCTOR_OTEL_DOUBLE_SETUP`.

### Rules for every worker

- Give workers their own `service.name` (`OTEL_SERVICE_NAME=my-app-filevora-worker`), so their spans and metrics are not mixed with the HTTP process. The **autospawned child inherits the parent's environment**, including `OTEL_SERVICE_NAME`; point `FILEVORA_TELEMETRY_SETUP` at a small wrapper instead (the HTTP process keeps `--import ./otel-setup.mjs`):

  ```js
  // otel-worker-setup.mjs (FILEVORA_TELEMETRY_SETUP=./otel-worker-setup.mjs)
  process.env.OTEL_SERVICE_NAME = 'my-app-filevora-worker';
  await import('./otel-setup.mjs');
  ```

  The same wrapper works for `filevora worker --telemetry-setup ./otel-worker-setup.mjs`.
- **Restart the workers after changing the setup.** A running worker, including a leased autospawned child, keeps the setup it started with.
- `filevora.queue.depth` is reported only by worker processes, and only when a meter provider is registered when the worker starts ([Metrics](#metrics)).

## Verify

### `filevora doctor`

Four experimental checks, never required: they do not change `ok` or the exit code, and never print paths, URLs, or secrets.

| Check | Passes with | Warns |
| --- | --- | --- |
| `otel-api` | `@opentelemetry/api 1.x.y installed`, or not installed while telemetry has no providers and no setup module | `DOCTOR_OTEL_API`: API missing while `tracerProvider`, `meterProvider`, or `setupModule` is set |
| `otel-providers` | `tracer: registered; meter: registered` | `DOCTOR_OTEL_PROVIDERS`: telemetry enabled, API installed, and a provider is the API no-op |
| `otel-privacy` | always; lists `recordIds`, `recordTenant`, `metricTenantAttribute`, `segmentSpans`, `propagateWebhooks` | never |
| `otel-worker-setup` | `sync` mode, telemetry disabled, a setup module, a `NODE_OPTIONS` preload, or no provider registered in this process | `DOCTOR_OTEL_WORKER_SETUP` (traces will break at the queue), `DOCTOR_OTEL_SETUP_MODULE` (module does not resolve), `DOCTOR_OTEL_DOUBLE_SETUP` (setup module and `NODE_OPTIONS` preload) |

The doctor reports the process it runs in. Run it with the app's environment, `FILEVORA_TELEMETRY_SETUP` included: `node --import ./otel-setup.mjs ./node_modules/filevora/bin/filevora.js doctor --json` passes `otel-worker-setup` only when that variable (or `telemetry.setupModule`) is set there. With separate `filevora worker` processes started with `--telemetry-setup` (`distributed`, or `worker` with `FILEVORA_WORKER_AUTOSPAWN=false`), the doctor cannot see their flags and `DOCTOR_OTEL_WORKER_SETUP` is expected; the check's explanation says so. `npx filevora doctor` has no SDK unless you start it with `node --import ./otel-setup.mjs`; `files.doctor()` and `GET /health` (handler option `health: true`) report your HTTP process. With the API installed (often as a transitive dependency) and no SDK, `GET /health` shows `otel-providers` as `warn`, because `telemetry.enabled` defaults to `true`. Set `FILEVORA_OTEL_ENABLED=false` if you do not want telemetry. Details: [docs/agents/doctor.md](agents/doctor.md).

### `captureTelemetry()` in your tests

`filevora/testing` exports `captureTelemetry()` (experimental): in-memory span and metric capture for your own integration tests. Install the SDK as **dev dependencies of your tests**:

```bash
pnpm add -D @opentelemetry/api @opentelemetry/sdk-trace @opentelemetry/sdk-metrics @opentelemetry/context-async-hooks
```

```ts
import assert from 'node:assert/strict';
import { captureTelemetry, createTestFiles, samplePng, uploadBytes } from 'filevora/testing';

const tel = await captureTelemetry();
const harness = await createTestFiles({
  telemetry: { tracerProvider: tel.tracerProvider, meterProvider: tel.meterProvider },
});
try {
  await uploadBytes(harness, samplePng(), 'pixel.png', 'image/png');
  assert.ok(tel.spanNames().includes('filevora.upload.complete'));
  const metrics = await tel.metrics();
  assert.ok(metrics.some((metric) => metric.name === 'filevora.upload.count'));
} finally {
  await harness.close();
  await tel.stop();
}
```

- `spans()` returns `CapturedSpan` objects (`name`, `kind`, `scope`, `traceId`, `spanId`, `parentSpanId`, `links`, `attributes`, `events`, `status`); `spanNames()` the names; `metrics()` (async) `CapturedMetric` objects with their points; `reset()` (async) clears both; `stop()` undoes everything.
- SDK 3.x (`@opentelemetry/sdk-trace`) and SDK 2.x (`@opentelemetry/sdk-trace-base`) both work. The packages are resolved from `resolveFrom` (a directory, file path, or `file:` URL such as `import.meta.url`, useful in monorepos), then from `process.cwd()`, then from Filevora's location. Missing packages throw `INVALID_CONFIG` naming them.
- A context manager is installed only when none propagates across `await`. `{ global: true }` also registers the providers (and a W3C propagator when `@opentelemetry/core` resolves) as globals, for code that uses the global API; `stop()` restores the previous globals.
- Other instrumentation scopes that use these providers are captured too: filter on `scope === 'filevora'`.

## Trace model

### Request, queue, worker, webhook

A chunked image upload with a separate worker (`processing.mode: 'worker'` or `'distributed'`):

```text
POST /api/files/uploads/:uploadId/complete           host SERVER span (http.route set by Filevora)
└─ filevora.upload.complete                          filevora.route=complete, filevora.upload.mode=chunked
   ├─ filevora.upload.sniff                          filevora.bytes = bytes read for type detection (≤ 64)
   ├─ filevora.upload.assemble                       filevora.count = parts
   │  └─ filevora.storage.get / filevora.storage.put
   ├─ filevora.upload.scan                           only with a malware scanner
   ├─ event filevora.event.written                   span event per event-log row
   └─ filevora.job.enqueue                PRODUCER   messaging.system=bullmq, filevora.job.type=preset
          ┆ link (filevora.link.type=enqueue)
filevora.job.process                      CONSUMER   new trace; filevora.job.attempt, filevora.outcome
├─ filevora.storage.get
├─ filevora.processing.sharp                         one per output variant
├─ filevora.storage.put
├─ event filevora.event.written
└─ filevora.job.enqueue                   PRODUCER   the completion webhook (when one is configured)
       ┆ link
filevora.job.process (filevora.job.type=webhook)
└─ filevora.webhook.deliver               CLIENT     filevora.webhook.event, http.response.status_code
```

- **Links, not parents.** The worker's `filevora.job.process` starts a **new trace** with a span link to `filevora.job.enqueue`. Jobs can wait for hours and be retried; links keep each attempt in its own trace. Backends that support span links let you jump between the two traces.
- **Sync mode** (`processing.mode: 'sync'`, used by `createTestFiles`): the job span is a **child** of the request's operation span; there is no enqueue span and no `messaging.*` attribute.
- **Carrier.** Job data gets a top-level `telemetry` field with W3C `traceparent` (and `tracestate`) only. Baggage and vendor headers are dropped, because job data is stored in Redis. It is never part of the job payload, the jobs API, events, or webhooks, and with telemetry off the job data is exactly the 1.4 shape.
- **Rolling upgrades.** 1.4.x workers ignore the new field and run the job; 1.5.0 workers run jobs enqueued without it, unlinked.
- **Retries.** A retried job (`files.retryJob`, `POST /jobs/:jobId/retry`) links to the failed attempt with `filevora.link.type = retry_of`. When a queued attempt fails and its span is **sampled**, the worker stores the attempt's `traceparent` in Redis under `filevora:otel:job:{queueName}:{jobId}` for `jobs.failedRetentionDays` days (no file path, no payload). No key (attempt unsampled, key expired, Redis unreachable, sync mode) means no retry link, never an error. BullMQ's own automatic retries are attempts of one job: one `filevora.job.process` span per attempt, `filevora.outcome = retried` then `succeeded` or `failed`, with `filevora.job.terminal`.
- **Webhooks.** A webhook is its own job (`filevora.job.type = webhook`). Outgoing webhook requests carry **no** `traceparent` unless `telemetry.propagateWebhooks` is `true` ([Configuration](#configuration)).

### Long polls and streams

- `GET /events?wait=N`: the `filevora.events.read` span covers the first query and **ends when the wait starts** (`filevora.events.long_poll = true`, `filevora.events.wait_ms`). If the wait ends with new events (or a failed re-query), a short sibling `filevora.events.read` span records the re-query with `filevora.events.count`. An empty wait records nothing.
- Errors thrown before the service runs on `GET /events` (authorization, query validation) produce no Filevora span on that route; only the host's server span shows the status.
- Server-sent event streams (`GET /events/stream`, `GET /files/:fileId/progress` as `text/event-stream`) get one setup span (`filevora.events.stream`, `filevora.job.read`) that ends when the response starts. The polling loop inside runs with Filevora spans suppressed. `files.watchEvents()` and `files.watchProgress()` behave the same way.
- **The host's server span still lasts as long as the connection**: a 30-second long poll or a 10-minute SSE stream is a 30-second or 10-minute server span. Exclude these routes from latency alerts, or ignore them in the host instrumentation.

### Event correlation

The event log has no trace id column in 1.5.0. Every event-log write adds a span event `filevora.event.written` (`filevora.event.type`, and `filevora.event.id` when `recordIds` is on) to the active span, so searching your backend for an event id finds its trace. A write inside a database transaction that later rolls back still leaves its span event and its `filevora.events.written` count. Audit rows are event-log rows too: a trash span carries `file.trashed` and `audit.file.trash`.

### Errors

- A Filevora error with an HTTP status below 500 (404, 403, 409, 413, 422, 429, ...) leaves the span status **unset** and sets `error.type` and `filevora.error.code` to the code (`FILE_NOT_FOUND`, `QUOTA_EXCEEDED`, ...). A client error is not a server error.
- Status 500 and above, unknown errors (`error.type = _OTHER`), and every failed **job attempt** set status ERROR.
- `CANCELLED` leaves the status unset with `filevora.outcome = cancelled`.
- The recorded exception uses the code as its name and the **catalog** message (`redacted` for unknown errors), never the dynamic message or stack, which can contain filenames, object keys, or FFmpeg output.

## Spans

Every span name, its kind, and its attributes are listed in the generated [catalog](reference/telemetry.md#spans). In short:

| Span | Kind | Where |
| --- | --- | --- |
| `filevora.<operation>` (`filevora.upload.complete`, `filevora.file.list`, `filevora.jobs.retry`, ... one per route-table operation) | internal | HTTP routes and the same SDK methods. A method called inside an active operation reuses its span. |
| `filevora.delivery.serve` | internal | Token, public, and HLS delivery (`filevora.delivery.kind`, `filevora.delivery.range`, `filevora.bytes`). HLS segments only with `segmentSpans`. |
| `filevora.events.stream` | internal | SSE setup ([Long polls and streams](#long-polls-and-streams)). |
| `filevora.upload.sniff`, `.assemble`, `.scan` | internal | Upload completion steps. |
| `filevora.upload.download` | client | URL import download; `server.address` is the host name only. |
| `filevora.job.enqueue` / `filevora.job.process` | producer / consumer | Queue ([Trace model](#trace-model)). |
| `filevora.processing.probe`, `.ffmpeg`, `.sharp`, `.poppler`, `.soffice`, `.placeholder` | internal | Processing steps. `filevora.ffmpeg.operation` says what an FFmpeg run produces; arguments are never recorded. Placeholder spans never record ThumbHash, BlurHash, or color values. |
| `filevora.hls.publish`, `filevora.hls.upload` | internal | HLS encode and upload, with segment and rendition counts. No span per segment upload. |
| `filevora.storage.<operation>` | client | Every S3 call of the built-in driver (`put`, `get`, `get_range`, `head`, `delete`, `delete_batch`, `list`, `multipart_*`). `get` ends at the first byte; the body stream is never wrapped. Local presigning opens no span. |
| `filevora.ai.describe`, `filevora.ai.embed` | client | Gemini calls: `gen_ai.request.model`, token counts when Gemini returns them, never content. |
| `filevora.webhook.deliver` | client | One webhook POST: event type and status, never the URL or host. |
| `filevora.mcp.tool` | internal | One MCP tool call or resource read, stdio or HTTP ([MCP](#mcp)). |
| `filevora.db.migrate`, `.retention.sweep`, `.trash.purge_expired`, `.jobs.reconcile`, `.usage.compute` | internal | Maintenance work. `db.migrate` is one span per database open or `migrate()` call, not per statement; the startup migration is a child of the first operation that opens the database. |

Notes:

- Token-authenticated delivery spans are named `filevora.delivery.serve`, not `filevora.delivery.sign`, because they serve bytes; their `filevora.operation` attribute is still `delivery.sign`, the `authorize` vocabulary.
- `filevora.file.id` comes from the verified token on private routes and from the path on `/public/:fileId/...`. Ids from URL path parameters are recorded when they have the id shape, even if no such file exists.
- `filevora.upload.sniff` on chunked uploads sets `filevora.bytes` to the bytes read for type detection (at most 64); the direct-upload sniff spans do not set it.
- Storage and processing spans appear only inside a Filevora span (a request, an SDK call, or a job). Host code that calls a storage driver directly records nothing.

## Metrics

All metrics use UCUM units and explicit histogram bucket advice; hosts can override buckets with Views or use exponential histograms. Prometheus-style names depend on your exporter or collector (dots become underscores and unit suffixes are added, for example `filevora_job_duration_seconds`; see [Dashboards and alerts](#dashboards-and-alerts)).

| Metric | Instrument | Unit | Attributes | Meaning |
| --- | --- | --- | --- | --- |
| `filevora.upload.count` | counter | `{upload}` | `filevora.upload.mode`, `filevora.outcome`, `filevora.error.code` | Upload completions (`chunked`, `direct`, `url`, `text`) by outcome. Counted once the upload is known: a complete call for an unknown upload or a URL import rejected at request time is not counted. A repeated complete of a finished upload is not counted again. |
| `filevora.upload.size` | histogram | `By` | `filevora.upload.mode`, `filevora.file.kind` | Size of successful uploads. |
| `filevora.upload.duration` | histogram | `s` | `filevora.upload.mode`, `filevora.outcome` | Upload creation to completion; URL imports: download start to stored; text files: the call. |
| `filevora.job.count` | counter | `{job}` | `filevora.job.type`, `filevora.outcome`, `filevora.error.code` | Job attempt outcomes: `succeeded`, `failed`, `retried` (failed with a retry left), `cancelled`, `lost` (from reconciliation). |
| `filevora.job.duration` | histogram | `s` | `filevora.job.type`, `filevora.outcome` | Duration of one attempt. |
| `filevora.job.wait` | histogram | `s` | `filevora.job.type` | Time queued before an attempt started, retry backoff included. Queued jobs only. |
| `filevora.job.attempts` | histogram | `{attempt}` | `filevora.job.type` | Attempts used when a job reaches a terminal outcome. |
| `filevora.queue.depth` | observable gauge | `{job}` | `filevora.queue.state` | Jobs by state (`waiting` incl. prioritized, `active`, `delayed`, `failed`). Worker processes only, read at most every 15 s. |
| `filevora.processing.step.duration` | histogram | `s` | `filevora.processing.step`, `filevora.outcome` | Duration of one step (`probe`, `ffmpeg`, `sharp`, `poppler`, `soffice`, `gemini`, `embedding`, `placeholder`, `smart_crop`, `s3`). |
| `filevora.delivery.count` | counter | `{request}` | `filevora.delivery.kind`, `filevora.status_class` | HTTP delivery requests by kind and status class, HLS segments and errors included. |
| `filevora.delivery.bytes` | counter | `By` | `filevora.delivery.kind` | `Content-Length` of proxied 200/206 delivery responses. |
| `filevora.storage.operation.duration` | histogram | `s` | `filevora.storage.operation`, `filevora.outcome` | Duration of each S3 call (`get` = time to first byte), HLS segment PUTs included. |
| `filevora.webhook.delivery.count` | counter | `{delivery}` | `filevora.outcome`, `filevora.status_class` | Webhook POST attempts. Blocked targets and network errors are `failed` without a status class. |
| `filevora.quota.rejections` | counter | `{rejection}` | `filevora.upload.mode`, `filevora.quota.source` | Requests rejected by a quota (`policy` or `config`); `transform` covers merge, split, and transform, also when the worker rejects the output. |
| `filevora.dedup.hits` | counter | `{hit}` | `filevora.dedup.mode`, `filevora.dedup.scope`, `filevora.dedup.outcome` | Content deduplication hits when bytes were not stored again. |
| `filevora.dedup.saved_bytes` | counter | `By` | `filevora.dedup.mode`, `filevora.dedup.scope`, `filevora.dedup.outcome` | Original bytes not written to object storage because existing content was reused. |
| `filevora.bulk.items` | counter | `{item}` | `filevora.bulk.operation`, `filevora.bulk.mode`, `filevora.outcome` | Bulk items processed in one run or async chunk (success and per-item failure). |
| `filevora.bulk.duration` | histogram | `s` | `filevora.bulk.operation`, `filevora.bulk.mode`, `filevora.outcome` | Wall time for one bulk run (sync) or async chunk. |
| `filevora.archive.count` | counter | `{file}` | `filevora.outcome` | Files included in a streamed ZIP after revalidation. |
| `filevora.archive.bytes` | counter | `By` | `filevora.outcome` | `Content-Length` of a streamed ZIP archive. |
| `filevora.archive.duration` | histogram | `s` | `filevora.outcome` | Time from stream open until the ZIP body finishes. |
| `filevora.placeholder.duration` | histogram | `s` | `filevora.outcome` | Wall time for one placeholder computation (ThumbHash, BlurHash, dominant color). Hash strings and hex colors are never metric attributes. |
| `filevora.smart_crop.duration` | histogram | `s` | `filevora.smart_crop.detector`, `filevora.outcome` | Wall time for one smart-crop run (detection and encodes). Coordinates, file ids, and tenant ids are never metric attributes. |
| `filevora.smart_crop.count` | counter | `{run}` | `filevora.smart_crop.detector`, `filevora.outcome` | Smart-crop runs by detector and outcome. Coordinates, file ids, and tenant ids are never metric attributes. |
| `filevora.trash.operations` | counter | `{operation}` | `filevora.trash.operation`, `filevora.trash.reason` | `trash`, `restore`, `purge`, `empty` by reason (`user`, `retention`, `expired`). Repeats that change nothing are not counted; permanent `delete()` is not a trash operation. |
| `filevora.events.written` | counter | `{event}` | `filevora.event.type` | Event-log rows written. |
| `filevora.mcp.tool.calls` | counter | `{call}` | `filevora.mcp.tool`, `filevora.mcp.transport`, `filevora.outcome`, `filevora.error.code` | MCP tool calls and resource reads ([MCP](#mcp)). |
| `filevora.mcp.limit.unavailable` | counter | `{decision}` | `filevora.mcp.limit`, `filevora.mcp.limit.decision`, `filevora.mcp.transport` | MCP limit decisions taken without Redis ([MCP](#mcp)). |

Read these before building dashboards and alerts:

- **Queue depth.** `filevora.queue.depth` is registered only in worker processes (CLI worker and autospawned child), only when a meter provider is registered at worker start (every other metric also picks up a provider registered later), and is read from Redis at most every 15 s when your reader collects. The gauge is unregistered when the worker stops, before the final flush, so a worker that runs for less than one export interval (`--once`, short `--max-idle-ms`) reports no queue depth. **Several workers report the same queue: aggregate with `max`, not `sum`.** The retention scheduler keeps one job in `delayed` at all times, and its first run shows briefly in `waiting`. HTTP processes never read the queue.
- **S3 is counted twice on purpose.** Every S3 call (also from uploads and delivery) is in `filevora.processing.step.duration{filevora.processing.step="s3"}` and again, per operation, in `filevora.storage.operation.duration`. Exclude step `s3` when you add up processing time.
- **Delivery metrics count HTTP requests only.** Direct SDK calls to `openOriginal`, `openPublic`, `openHlsPrivate`, and `openHlsPublic` are not counted. Kinds: `content` (attachment URLs and download tickets), `proxy` (`signProxyUrl`), `public`, `redirect` (the 302 from `/public/{id}/hls`), `hls_playlist`, `hls_segment` (segments and init files). `filevora.delivery.bytes` is the `Content-Length` of 200/206 responses: an aborted download counts in full, a 302 (HLS redirect mode, the default) counts nothing, `HEAD` counts nothing.
- **Bucket boundaries.** Durations (`upload.duration`, `job.duration`, `job.wait`, `processing.step.duration`): 5 ms to 4 h (`0.005 … 14400` s). Storage: 1 ms to 60 s. Upload size: 1 KiB to 10 GiB. Attempts: 1, 2, 3, 4, 5, 10, 20. The exact lists are in `filevora manifest --json` (`catalog.telemetry.metrics[].buckets`).
- **Tenant.** `filevora.tenant.id` appears on metric points only with `metricTenantAttribute` ([Cardinality](#cardinality-and-cost)), on upload, quota, job, trash, and event metrics. Delivery, storage, step, webhook, and queue metrics never have it.
- **No ids.** File ids, job ids, user or owner ids, event ids, and route parameters are never metric attributes.

## MCP

The MCP server (`filevora mcp` and `createFilesMcpHandler`, experimental, 1.6.0) records:

- **Span `filevora.mcp.tool`** for every tool call and resource read. Attributes: `filevora.mcp.tool` (the catalog tool name, or `resource.file`, `resource.text`, `resource.list`, `resource.static`), `filevora.mcp.scope` (`read`, `write`, `delivery`, `none`), `filevora.mcp.transport` (`stdio`, `http`), `filevora.outcome` (`success`, `error`), the error code on failures, and `filevora.tenant.id` with `recordTenant`. The service spans of the call (`filevora.file.list`, `filevora.file.trash`, ...) are its children. Tool arguments, results, URLs (also signed delivery links), file paths, names, and the principal are never recorded. The MCP SDK's own OpenTelemetry instrumentation stays off.
- **Counter `filevora.mcp.tool.calls`** by tool, transport, and outcome, with the error code on failures: `RATE_LIMITED` (a [limit](errors/RATE_LIMITED.md) was hit), `FORBIDDEN` (the host `authorize` callback denied), `CANCELLED` (the client cancelled or disconnected), `_OTHER` (errors outside the catalog). Tool names are a closed list, so the attribute is safe for metrics. Calls the MCP SDK rejects at input validation (unknown or removed arguments, wrong types) are answered before Filevora's dispatcher, on stdio and HTTP alike: they open no span, are not counted, and do not use the rate budget.
- **Counter `filevora.mcp.limit.unavailable`** (HTTP only) for every limit decision taken while Redis did not answer within 250 ms, or during the 5 s that follow such a failure, by limit kind (`rate`, `concurrency`) and decision (`allow` with the default fail-open `FILEVORA_MCP_LIMITS_ON_REDIS_ERROR`, `deny` otherwise). Any increase means limits were not enforced (or calls were refused): check Redis.

## Dashboards and alerts

Two ready-made files, built only from the metrics above (experimental, like the metrics they read):

- [docs/observability/grafana-dashboard.json](observability/grafana-dashboard.json): a Grafana dashboard (schema 39, import it under **Dashboards → New → Import**). Variables: `datasource` (any Prometheus-compatible source: Prometheus, Mimir, Thanos, Grafana Cloud), `job`, and `instance`. Rows: uploads, jobs and queue, processing and storage, delivery, webhooks/quotas/trash/events, MCP, and a collapsed **Tenant (requires metricTenantAttribute)** row that stays empty unless you turned that flag on.
- [docs/observability/alerts.yaml](observability/alerts.yaml): Prometheus alerting rules (one `filevora` group): job failure ratio, waiting queue depth, p95 job wait, storage error ratio, webhook failure ratio, quota rejection spikes (informational), and delivery 5xx ratio. Thresholds marked `PLACEHOLDER` depend on your traffic. Each rule has a `summary` and a `runbook_url` pointing to [Alert runbooks](#alert-runbooks).

Neither file is in the npm package; copy them from the repository at the tag of the Filevora version you run. Tests check every metric and label name in both files against the catalog, check that every catalog metric has a panel, and check that no query uses a file, job, or user id.

### Prometheus names

The files assume the **default OTLP → Prometheus translation**, `UnderscoreEscapingWithSuffixes`. It is the default `otlp.translation_strategy` of Prometheus's own OTLP receiver (`--web.enable-otlp-receiver`) and the default `translation_strategy` of the OpenTelemetry Collector `prometheus` exporter; the Collector `prometheusremotewrite` exporter does the same with `add_metric_suffixes: true` (its default):

- Dots and other characters Prometheus does not allow become `_`, in metric names and in attribute (label) names: `filevora.upload.mode` → `filevora_upload_mode`.
- The UCUM unit becomes a suffix unless the name already ends with it: `s` → `_seconds`, `By` → `_bytes`. Annotation units in braces (`{upload}`, `{job}`, `{request}`) add nothing.
- Counters get `_total`; histograms are exposed as `_bucket`, `_sum`, and `_count`; the gauge keeps its name.
- `service.name` (with `service.namespace/` in front when set) becomes the `job` label, and `service.instance.id` becomes `instance`.
- When Prometheus *scrapes* the Collector `prometheus` exporter, set `honor_labels: true` on that scrape job; otherwise Prometheus replaces `job` and `instance` with the Collector's own and keeps the originals as `exported_job` and `exported_instance`, and the dashboard's `job` variable lists only the Collector. Pushing through the OTLP receiver or remote write has no such rewrite.

| Catalog metric | Prometheus series |
| --- | --- |
| `filevora.upload.count` (counter, `{upload}`) | `filevora_upload_count_total` |
| `filevora.upload.size` (histogram, `By`) | `filevora_upload_size_bytes_bucket` (`_sum`, `_count`) |
| `filevora.job.duration` (histogram, `s`) | `filevora_job_duration_seconds_bucket` |
| `filevora.job.attempts` (histogram, `{attempt}`) | `filevora_job_attempts_bucket` |
| `filevora.queue.depth` (gauge, `{job}`) | `filevora_queue_depth` |
| `filevora.delivery.bytes` (counter, `By`) | `filevora_delivery_bytes_total` |

If your pipeline uses another strategy, adjust the queries: `UnderscoreEscapingWithoutSuffixes` (or `add_metric_suffixes: false`) drops `_total`, `_seconds`, and `_bytes`; `NoUTF8EscapingWithSuffixes` and `NoTranslation` keep the dots (`{"filevora.upload.count_total"}` style UTF-8 selectors). A Collector `namespace` option adds a prefix. Exponential (native) histograms configured through Views have no `_bucket` series: use `histogram_quantile` on the native histogram instead.

How the panels follow the [notes above](#metrics): queue depth is `max by (filevora_queue_state)`, never a sum; processing step panels filter `filevora_processing_step!="s3"` (S3 time is in the storage panels); delivery panels show HTTP requests only. Ratio alerts also need a minimum volume (`and sum(increase(...)) >= N`, a placeholder), so a quiet instance does not page on one failure. Before shipping edited rules, run `promtool check rules docs/observability/alerts.yaml`.

### Alert runbooks

#### FilevoraJobFailureRatioHigh

More than 5% of terminal job outcomes of one `filevora.job.type` are `failed` or `lost` over 15 minutes (at least 5 jobs; `retried` attempts do not count). Open the "Job failures by type and error code" panel and look up the `filevora_error_code` in the error pages (`docs/errors/<CODE>.md`); `lost` jobs carry `TIMEOUT` or `NOT_FOUND` from reconciliation (a worker died or Redis lost the job). `filevora doctor` finds missing FFmpeg or pdftoppm on workers; `filevora jobs list --tenant <id> --state failed` shows the jobs. Fix the cause, then retry them (`filevora jobs retry --failed --tenant <id>` or `--all-tenants`, optionally `--error-code <CODE> --dry-run` first, or `files.retryJobs`, [docs/jobs.md](jobs.md)). With traces, filter `filevora.job.process` spans by `filevora.outcome=failed`.

#### FilevoraQueueBacklog

The `waiting` queue has stayed above the threshold for 10 minutes: workers are down, too few, or stuck on long jobs. Check that workers run (`filevora doctor` → Redis, `otel-worker-setup`), compare `filevora.job.duration` with the arrival rate, and scale workers or `FILEVORA_WORKER_CONCURRENCY`. One `delayed` job is normal (the retention scheduler).

#### FilevoraJobWaitHigh

p95 time between enqueue and start of an attempt is above 5 minutes. Same causes as the backlog alert; retry backoff counts as wait, so many `retried` outcomes in "Job throughput" also raise it.

#### FilevoraStorageErrorRatioHigh

More than 1% of S3 calls failed over 10 minutes. Check the storage endpoint, credentials, and bucket (`filevora doctor` → S3) and the "Storage error ratio by operation" panel. Uploads and delivery fail with `STORAGE_UNAVAILABLE` while this lasts.

#### FilevoraWebhookFailureRatioHigh

More than 10% of webhook POSTs failed over 15 minutes. Failures without a status class are blocked targets or network errors; `4xx`/`5xx` come from the receiver. Fix the receiver, then replay the missed events (`filevora events replay`, [docs/reference/cli.md](reference/cli.md)). Doctor reports recent webhook delivery failures.

#### FilevoraQuotaRejectionsSpike

Informational: quota rejections are at least 3x their daily average. Usually tenants at their limit after a usage burst or a policy change (`quota_source="policy"`), or a configured quota that is too low (`"config"`). Check your quota policy and `files.getUsage`.

#### FilevoraDelivery5xxRatioHigh

More than 1% of delivery requests returned 5xx over 10 minutes. Usually storage (see the storage alert) or the database. Check "Delivery requests by kind and status class" for the affected kind, and the host's own HTTP server logs.

## Privacy

### Never recorded by Filevora

- Delivery tokens and any URL that contains one (`/content/:token`, `/content/hls/:token/...`), HLS tokens, S3 presigned URLs.
- Object keys and key prefixes (`{tenantHash}/{fileId}_...`), bucket names.
- Signing, webhook, S3, and Gemini secrets; database and Redis URLs.
- File bytes, text-file bodies, descriptions, tags, prompts, Gemini requests and responses.
- Filenames (`originalName`, download names, `content-disposition`), attrs keys and values.
- IP addresses; webhook URLs and hosts; remote import paths and queries (the host name only, as `server.address`).
- FFmpeg, Poppler, and LibreOffice arguments and output; error messages and stacks other than the catalog message.

Every attribute passes an allowlist with a value shape per key (ids, error codes, enums, preset names, model names, host names); a value that fails its shape, or that `redactString` would change (it looks like a key or token), is dropped, never rewritten. A test runs every flow (uploads of every mode, URL import, transforms, delivery of every kind including HLS, trash, usage, jobs, events, webhooks, AI) with seeded secrets and asserts that none of them, in plain, URL-encoded, base64, or hex form, appears in any span, attribute, event, status, or metric.

### Flags

| Option | Env var | Default | Effect |
| --- | --- | --- | --- |
| `telemetry.recordIds` | `FILEVORA_OTEL_RECORD_IDS` | `true` | File, job, BullMQ message, and event ids on **spans** (never metrics). |
| `telemetry.recordTenant` | `FILEVORA_OTEL_RECORD_TENANT` | `false` | Tenant id on spans. Tenant ids can be customer names: ask before you turn it on. |
| `telemetry.metricTenantAttribute` | `FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE` | `false` | Tenant id on metric points ([cost](#cardinality-and-cost)). |
| `telemetry.propagateWebhooks` | `FILEVORA_OTEL_PROPAGATE_WEBHOOKS` | `false` | `traceparent` / `tracestate` on webhook requests. This shows your trace ids to the receiver. |

Tenant ids are recorded only when they look like an identifier: `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` (slugs, UUIDs, `org:42`, domains). Values with spaces, `@`, `/`, or more than 128 characters are dropped. The retention scheduler's jobs run with tenant `system`, so `system` appears next to your tenants when a tenant flag is on.

### `delivery.accessLoggingEnabled`

`delivery.accessLoggingEnabled` (`FILEVORA_ACCESS_LOGGING_ENABLED`) is a stable 1.0 option that **emits nothing today**, and telemetry does not read it. Delivery visibility comes from the `filevora.delivery.serve` spans and the `filevora.delivery.*` metrics.

## Redacting the host's own instrumentation

Filevora controls only its own spans. Generic instrumentations in your process record what they see, and several of them see Filevora's credentials:

| Instrumentation | What it can record | What to do |
| --- | --- | --- |
| `@opentelemetry/instrumentation-http` (incoming) | `url.path`, `url.full`, `http.target`, `http.url` with `/content/{token}` and `/content/hls/{token}/...` | Redact with the span processor below, or ignore delivery paths. |
| `@opentelemetry/instrumentation-http` (outgoing) | Full URLs of URL imports (path and query), and of S3 requests (object keys in the path) | Redact client URLs (processor below) or ignore those hosts. |
| `@opentelemetry/instrumentation-undici` / fetch | Webhook URLs (and any token in their query), Gemini URLs (model name, Gemini file names) | Redact client URLs. The Gemini API key travels in the `x-goog-api-key` header, never in the URL; webhook signatures in `x-filevora-signature`. Never list these headers (or `authorization`) in `headersToSpanAttributes`. |
| `@opentelemetry/instrumentation-aws-sdk` | Bucket name and, depending on the version, the object key | Filevora already records each S3 call as `filevora.storage.*`: disable it (`'@opentelemetry/instrumentation-aws-sdk': { enabled: false }` in `getNodeAutoInstrumentations`). |
| `@opentelemetry/instrumentation-ioredis` / `-redis` | `db.statement` | Make sure the statement serializer drops values: the delivery URL cache (`filevora:delivery:`) stores signed URLs, and BullMQ job data holds webhook URLs and secrets. |
| `@opentelemetry/instrumentation-pg` / `-mysql2` | SQL text; parameter values with `enhancedDatabaseReporting` | Keep `enhancedDatabaseReporting` off: values include filenames, attrs, and descriptions. |

### Span processor (example)

Example, verify it against your SDK version. It rewrites delivery tokens in every string attribute and span name, and reduces client span URLs to their origin. Put it first in `spanProcessors` (`NodeSDK` uses `spanProcessors` instead of `traceExporter` when you pass it, so add the exporter's processor yourself):

```js
// redact-filevora.mjs
const TOKEN_IN_PATH = /(\/content\/(?:hls\/)?)[^/?#\s]+/g;
const CLIENT = 2; // SpanKind.CLIENT
const URL_KEYS = ['url.full', 'http.url'];
const PATH_KEYS = ['url.path', 'url.query', 'http.target'];

function redact(value) {
  return value.replace(TOKEN_IN_PATH, '$1:token');
}

export class RedactFilevoraProcessor {
  onStart(span) {
    const attributes = span.attributes ?? {};
    for (const [key, value] of Object.entries(attributes)) {
      if (typeof value === 'string' && value.includes('/content/')) {
        span.setAttribute(key, redact(value));
      }
    }
    if (span.name.includes('/content/')) span.updateName(redact(span.name));
    if (span.kind === CLIENT) {
      // Outgoing calls: keep scheme and host, drop path and query
      // (URL imports, S3 object keys, webhook URLs).
      for (const key of URL_KEYS) {
        const value = attributes[key];
        if (typeof value !== 'string') continue;
        try {
          span.setAttribute(key, new URL(value).origin);
        } catch {
          span.setAttribute(key, '[redacted]');
        }
      }
      for (const key of PATH_KEYS) {
        if (typeof attributes[key] === 'string') span.setAttribute(key, '[redacted]');
      }
    }
  }
  onEnd() {}
  forceFlush() {
    return Promise.resolve();
  }
  shutdown() {
    return Promise.resolve();
  }
}
```

This setup imports two more packages directly: `pnpm add @opentelemetry/sdk-trace @opentelemetry/instrumentation-http` (pnpm does not let you import the copy that `sdk-node` depends on).

```js
// otel-setup.mjs with redaction and HTTP instrumentation (SDK 3.x)
import { NodeSDK } from '@opentelemetry/sdk-node';
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { RedactFilevoraProcessor } from './redact-filevora.mjs';

export const sdk = new NodeSDK({
  spanProcessors: [
    new RedactFilevoraProcessor(),
    new BatchSpanProcessor({ exporter: new OTLPTraceExporter() }),
  ],
  metricReaders: [
    new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter() }),
  ],
  instrumentations: [new HttpInstrumentation()],
});
sdk.start();
```

SDK 2.x: import `BatchSpanProcessor` from `@opentelemetry/sdk-trace-base` (deprecated in SDK 3) and pass the exporter positionally, `new BatchSpanProcessor(new OTLPTraceExporter())`.

The processor sees the attributes an instrumentation sets when it starts a span, which is where the HTTP instrumentations put the URL. A repository test runs this exact processor against a server span and a client span and checks that no token and no path survive. The setup above was also checked by hand with `@opentelemetry/instrumentation-http` 0.302 on a real upload and proxy download: without the processor the server span's `url.path` held the `/content/` token and S3 client spans held the bucket and object key in `url.full`; with it, `url.path` was `/api/files/content/:token` and client `url.full` was the S3 origin only.

### Ignoring delivery paths instead

Delivery and HLS requests are high-volume and Filevora already counts them in `filevora.delivery.count`. You can skip their server spans entirely:

```js
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';

new HttpInstrumentation({
  ignoreIncomingRequestHook: (request) =>
    /\/(?:content|public)\//.test(request.url ?? ''),
});
```

Filevora's `filevora.delivery.serve` spans then become root spans (still without tokens).

## Cardinality and cost

- Metric attributes are bounded enums and codes. The tenant attribute is the only unbounded one, and it is off by default. With `metricTenantAttribute` every metric that carries it multiplies its series by the number of active tenants: with 10 000 tenants, `filevora.upload.count` alone can reach hundreds of thousands of series. Turn it on only with few tenants or a backend priced for it.
- HLS: a viewer requests one segment every few seconds. Without `segmentSpans` Filevora opens no span for segments and only counts them. The host's HTTP instrumentation still creates one server span per segment request unless you ignore or sample those paths.
- `filevora.job.process` spans for video can have dozens of children (FFmpeg runs, one Sharp span per output variant, S3 calls). HLS segment uploads open no storage spans.
- Long polls and SSE hold host server spans open ([Long polls and streams](#long-polls-and-streams)).

## Sampling

- Use a parent-based ratio sampler (`OTEL_TRACES_SAMPLER=parentbased_traceidratio`, `OTEL_TRACES_SAMPLER_ARG=0.1`). Filevora's spans follow the parent's decision within a trace.
- **Job spans start new traces**, so the worker's sampler decides for them on its own (they are roots with links). Jobs are far fewer than requests: sample them at a higher ratio in the worker (for example `OTEL_TRACES_SAMPLER_ARG=1` in the worker's environment) to keep every failure.
- Retry links exist only for failed attempts that were sampled.
- For delivery and HLS traffic, prefer the `filevora.delivery.*` metrics and drop or sample the host's server spans for `/content/` and `/public/` paths heavily.
- Metrics are not sampled.

## Overhead

- **API not installed:** every call is a constant no-op; `@opentelemetry/api` is never loaded. `FILEVORA_OTEL_ENABLED=false` has the same effect with the API installed.
- **API installed, no SDK:** the API's no-op spans; attribute builders are skipped when a span is not recording, and metric call sites build nothing while only the API's no-op meter is registered.
- **SDK registered:** the cost of your SDK and exporter for the spans and points listed above. Export is asynchronous and never blocks a request or a job; a failing exporter never fails one.

These modes are covered by tests that run every flow without the API (resolution blocked), with the API and no SDK, and with throwing providers, propagators, processors, and exporters, and compare the results with a telemetry-off baseline.

Measured on the maintainer's machine (Apple M5 Max, Node 26, indicative; [docs/benchmarks/observability.md](benchmarks/observability.md), script `scripts/bench-telemetry.ts`):

| Mode | Per span | Per metric call site | Upload and delivery throughput |
| --- | ---: | ---: | --- |
| API not installed | ≈ 87 ns (same as a bare `await`) | ≈ 4 ns | baseline |
| API, no SDK | ≈ 0.46 µs (+0.38 µs) | ≈ 20 ns | −2 to −3% (within noise) |
| SDK, 10% sampling, no-op exporters | ≈ 1.2 µs | ≈ 0.36 µs | −4% uploads, −6.5% deliveries on an in-memory harness |

**Bound:** with the API installed and no SDK, Filevora adds less than 0.5 µs per span and keeps request throughput within ±3% of a host without the API. A CI test fails above 20 µs per call (a loose guard against gross regressions that holds on loaded CI runners, not the measured value).

## Configuration

All options are experimental. Full list with defaults: [docs/configuration.md](configuration.md).

| Option | Env var | Default |
| --- | --- | --- |
| `telemetry.enabled` | `FILEVORA_OTEL_ENABLED` | `true` (no-op without a registered provider) |
| `telemetry.tracerProvider` | — (code-only) | the global provider |
| `telemetry.meterProvider` | — (code-only) | the global provider |
| `telemetry.recordIds` | `FILEVORA_OTEL_RECORD_IDS` | `true` |
| `telemetry.recordTenant` | `FILEVORA_OTEL_RECORD_TENANT` | `false` |
| `telemetry.metricTenantAttribute` | `FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE` | `false` |
| `telemetry.segmentSpans` | `FILEVORA_OTEL_SEGMENT_SPANS` | `false` |
| `telemetry.propagateWebhooks` | `FILEVORA_OTEL_PROPAGATE_WEBHOOKS` | `false` |
| `telemetry.setupModule` | `FILEVORA_TELEMETRY_SETUP` | unset |

CLI: `filevora worker --telemetry-setup <module>` ([docs/reference/cli.md](reference/cli.md)).

## Not instrumented

- **Logs.** Filevora has no logger and no OpenTelemetry Logs bridge in 1.5.0. Exceptions are recorded on spans; worker warnings stay `process.emitWarning`. See [ADR 0037](../adr/0037-observability-opentelemetry.md) (D19).
- **Database queries.** Use your `pg` / `mysql2` instrumentation. Filevora adds spans only for migrations, sweeps, reconciliation, and usage aggregation.
- **Custom `StorageDriver` implementations.** Only the built-in S3 driver (`createS3Storage`) is traced and timed.
- **BullMQ and ioredis internals** beyond the enqueue and process spans.
- **Direct SDK `open*` calls** in delivery metrics (they still get `filevora.delivery.serve` spans).
- **A trace id on stored events** ([Event correlation](#event-correlation)).

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| No Filevora spans at all | `@opentelemetry/api` missing (`otel-api`), no SDK registered (`otel-providers`), or `FILEVORA_OTEL_ENABLED=false`. Register the SDK before your app imports Filevora (`node --import`). |
| HTTP spans but no job spans; traces stop at the queue | The worker has no setup (`DOCTOR_OTEL_WORKER_SETUP`). [Worker setup](#worker-setup), then restart the workers. |
| Worker exits 1 with `Telemetry setup module ...` | The module path is wrong, it is a package name, or the module throws. Run `node --import ./otel-setup.mjs -e 0` from the same directory. |
| `FILEVORA_TELEMETRY_SETUP` process warning | The autospawned child could not resolve the setup module, or it exited right after start. Same check as above. |
| Duplicate registration errors from the API in the worker, or exports from two SDKs | Setup module and `NODE_OPTIONS` preload both set, so the SDK starts twice (`DOCTOR_OTEL_DOUBLE_SETUP`). Keep one. |
| Spans have no parent across `await` | No context manager (explicit providers without an SDK). Register `AsyncLocalStorageContextManager`. |
| No `filevora.queue.depth` | No meter provider registered when the worker started, the worker stopped before its first metric export, or you are looking at an HTTP process. |
| Queue depth doubled or tripled | Your dashboard sums several workers; use `max`. |
| `otel-providers` warns in `/health` | The API is installed without an SDK. Register one, or set `FILEVORA_OTEL_ENABLED=false`. |
| A token in a trace | It comes from the host's instrumentation, not from a `filevora.*` attribute. [Redact it](#redacting-the-hosts-own-instrumentation). |

More doctor codes: [docs/agents/doctor.md](agents/doctor.md), [docs/agents/troubleshooting.md](agents/troubleshooting.md).
