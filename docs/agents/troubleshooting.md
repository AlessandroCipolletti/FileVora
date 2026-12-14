# Troubleshooting

| Code                         | Cause                                                                            | Remedy                                                                                                           | Check                                 |
| ---------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `INVALID_CONFIG`             | Options or `FILEVORA_*` values failed validation                                 | Read `error.context.issues`                                                                                      | `npx filevora config validate --json` |
| `UNSAFE_PRODUCTION_CONFIG`   | Production SQLite metadata without `singleHostAcknowledged`                     | Set `FILEVORA_SINGLE_HOST_ACK=true` only when one host owns that SQLite file. Object bytes stay in S3.           | `npx filevora config validate --json` |
| `WORKER_UNSUPPORTED_RUNTIME` | `worker` plus `on-demand` spawn on serverless or edge                            | Use `processing.mode: "distributed"` and a separate worker process, or run a long-lived Node server              | `npx filevora config validate --json` |

Observability (experimental) doctor codes (`DOCTOR_OTEL_API`, `DOCTOR_OTEL_PROVIDERS`, `DOCTOR_OTEL_WORKER_SETUP`, `DOCTOR_OTEL_SETUP_MODULE`, `DOCTOR_OTEL_DOUBLE_SETUP`), the `FILEVORA_TELEMETRY_SETUP` process warning, and traces that stop at the queue are explained in [docs/observability.md](../observability.md#troubleshooting) and [doctor.md](doctor.md).

HLS output (experimental) errors (`HLS_UNSUPPORTED_SOURCE`, `DELIVERY_NOT_FOUND` on HLS URLs, `DOCTOR_FFMPEG_HLS`, `DOCTOR_HLS_LIMITS`, `DOCTOR_HLS_SCHEMA`) are explained in [docs/hls.md](../hls.md#troubleshooting) (doctor codes under [Requirements](../hls.md#requirements)) and in [hls.md](hls.md).

`filevora doctor --json` reports Node, config, S3, the host database, Redis, FFmpeg, libwebp, pdftoppm, trash backlog, jobs/events health (failed/stuck/lost, Redis failed set, event-log age), and webhook delivery failures. A missing FFmpeg, libwebp encoder, or pdftoppm is a warning. `ok` stays true when every required check passed. Video posters then use Sharp. Normalize skips the page-1 PNG, and a `pdf.pages` job fails with `PROCESSOR_UNAVAILABLE`, while text extraction still runs.
