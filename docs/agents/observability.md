# Observability (experimental)

**Experimental** since 1.5.0: OpenTelemetry traces and metrics are excluded from the 1.x semver promise ([ADR 0030](../../adr/0030-experimental-features.md)); span, metric, and attribute names may change in a minor. Tell the user it is experimental before you wire it in. Full guide: [docs/observability.md](../observability.md). Decision record: [ADR 0037](../../adr/0037-observability-opentelemetry.md). Every name: [docs/reference/telemetry.md](../reference/telemetry.md) or `filevora manifest --json` (`catalog.telemetry`).

## Decide

| Situation | Do |
| --- | --- |
| The host already runs an OpenTelemetry SDK (look for `@opentelemetry/sdk-node`, `instrumentation.ts`, `--import ./otel-setup.mjs`, `@vercel/otel`) | Install `@opentelemetry/api` next to `filevora`. Filevora uses the host's providers; nothing else to install. |
| The host has no OpenTelemetry | Ask the user which backend they use before adding an SDK or exporter. Never pick one for them. |
| The user does not want telemetry, and `/health` shows `otel-providers: warn` | `FILEVORA_OTEL_ENABLED=false`. |
| Jobs run in a worker process (`processing.mode` `worker` or `distributed`) | Configure the worker setup (below). Without it traces stop at the queue. |

## Steps

1. `pnpm add @opentelemetry/api` (peer `^1.9.0`). The SDK and exporters are the host's dependencies, in the host's bootstrap.
2. HTTP process: register the SDK before the app loads (`node --import ./otel-setup.mjs server.js`; Next.js: `instrumentation.ts` `register()` importing it when `NEXT_RUNTIME === 'nodejs'`). Copy-paste module: [docs/observability.md#setup-module-copy-paste](../observability.md#setup-module-copy-paste).
3. Workers, one of:
   - CLI worker: `filevora worker --telemetry-setup ./otel-setup.mjs` or `FILEVORA_TELEMETRY_SETUP=./otel-setup.mjs` (path or `file:` URL, never a package name).
   - Autospawned child: `FILEVORA_TELEMETRY_SETUP=./otel-setup.mjs` or `telemetry.setupModule`.
   - Or `NODE_OPTIONS=--import=./otel-setup.mjs`. Never both `NODE_OPTIONS` and `FILEVORA_TELEMETRY_SETUP`.
   - Workers get their own `OTEL_SERVICE_NAME` (for example `my-app-filevora-worker`). The autospawned child inherits the parent's environment, so give it a wrapper setup that sets `process.env.OTEL_SERVICE_NAME` and then imports `./otel-setup.mjs` ([example](../observability.md#rules-for-every-worker)). Restart workers after a setup change.
4. If the host enables HTTP, undici/fetch, AWS SDK, or Redis instrumentation, add the redaction: [docs/observability.md#redacting-the-hosts-own-instrumentation](../observability.md#redacting-the-hosts-own-instrumentation). This is mandatory: generic HTTP instrumentation records `/content/{token}` paths, and outgoing spans record object keys and webhook URLs.
5. Keep the privacy defaults unless the user decides otherwise: `FILEVORA_OTEL_RECORD_IDS=true`, `FILEVORA_OTEL_RECORD_TENANT=false`, `FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE=false`, `FILEVORA_OTEL_SEGMENT_SPANS=false`, `FILEVORA_OTEL_PROPAGATE_WEBHOOKS=false`.
6. Verify (below).
7. Dashboards and alerts, if the user runs Prometheus or Grafana: import [docs/observability/grafana-dashboard.json](../observability/grafana-dashboard.json) and load [docs/observability/alerts.yaml](../observability/alerts.yaml). Both assume the default OTLP → Prometheus translation (`filevora_upload_count_total`, `filevora_job_duration_seconds_bucket`); with another translation strategy adjust the names ([details](../observability.md#dashboards-and-alerts)). Tune the `PLACEHOLDER` thresholds with the user.

## Verify

```bash
node --import ./otel-setup.mjs ./node_modules/filevora/bin/filevora.js doctor --json
```

- Expect `otel-api` pass with a version, `otel-providers` pass (`tracer: registered; meter: registered`), and `otel-worker-setup` pass. The CLI doctor reports its own process: run it with the setup module and the app's environment (`FILEVORA_TELEMETRY_SETUP` included, or `otel-worker-setup` warns `DOCTOR_OTEL_WORKER_SETUP`), or read `GET /health` of the running app (`health: true`). With separate `filevora worker` processes started with `--telemetry-setup` (`distributed`, or `worker` with `FILEVORA_WORKER_AUTOSPAWN=false`), that warning is expected: the doctor cannot see other processes' flags.
- Warn codes: `DOCTOR_OTEL_API`, `DOCTOR_OTEL_PROVIDERS`, `DOCTOR_OTEL_WORKER_SETUP`, `DOCTOR_OTEL_SETUP_MODULE`, `DOCTOR_OTEL_DOUBLE_SETUP` ([doctor.md](doctor.md)). They never change `ok`.
- In the host's tests: `captureTelemetry()` from `filevora/testing`, with `@opentelemetry/sdk-trace`, `@opentelemetry/sdk-metrics`, and `@opentelemetry/context-async-hooks` as dev dependencies ([example](../observability.md#capturetelemetry-in-your-tests)). Assert on `spanNames()` and `await metrics()`; call `await tel.stop()` in `finally`.

## Facts to rely on

- Filevora never registers providers, exporters, propagators, or context managers. `captureTelemetry()` (tests only) is the one exception and undoes it in `stop()`.
- Job spans (`filevora.job.process`) start new traces **linked** to `filevora.job.enqueue`; in `sync` mode they are children of the request.
- Metric names, units, and attributes: [docs/observability.md#metrics](../observability.md#metrics). `filevora.queue.depth` comes from worker processes only: aggregate with `max`. `filevora.delivery.*` counts HTTP delivery requests only.
- No ids on metrics. Tenant id on spans only with `FILEVORA_OTEL_RECORD_TENANT=true`, on metrics only with `FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE=true`.
- `FILEVORA_OTEL_SEGMENT_SPANS=true` adds a span per HLS segment request. Segments are always counted in metrics.
- `FILEVORA_OTEL_PROPAGATE_WEBHOOKS=true` sends `traceparent` to webhook receivers (third parties see trace ids).
- MCP (1.6.0, experimental): one `filevora.mcp.tool` span per tool call or resource read (tool name, scope, transport, outcome, error code; never arguments, results, URLs, paths, or names), counters `filevora.mcp.tool.calls` and `filevora.mcp.limit.unavailable` (HTTP limit decisions taken without Redis: limits were not enforced, or calls were refused with `deny`).
- No logs, no database query spans (use the host's `pg` / `mysql2` instrumentation), no spans for custom `StorageDriver`s.

## Never

- Never install or configure an OpenTelemetry SDK or exporter inside Filevora options or on Filevora's behalf. It belongs in the host bootstrap, after asking the user which backend they use.
- Never turn on `recordTenant` or `metricTenantAttribute` without the user's decision (customer names, metric cost).
- Never put tokens, signed URLs, object keys, filenames, or webhook URLs into custom span attributes, and never list `authorization`, `x-goog-api-key`, or `x-filevora-signature` in an instrumentation's `headersToSpanAttributes`.
- Never log the setup module's environment (exporter headers often hold API keys) or Filevora secrets; use `redactConfig`.
- Never assume a trace continues across the queue without a worker setup; check `otel-worker-setup`.
- Never promise span or metric names as stable: the feature is experimental.
