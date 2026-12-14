# Stop conditions

Stop and tell the user when the request requires any of these:

- **No Redis or no worker process (serverless or edge only):** Filevora requires BullMQ on `REDIS_URL` and a separate `filevora worker` process. Auto-spawning a worker on serverless/edge fails with `WORKER_UNSUPPORTED_RUNTIME`.
- **No S3-compatible storage:** `filesystemStorage` is `unsupported`. `createFiles` throws `INVALID_CONFIG` without an S3 or MinIO bucket.
- **UI components, hosted account, billing, or CDN:** Filevora is a headless self-hosted SDK and does not ship hosted accounts, billing, or a managed cloud provider.
- **YouTube, HLS, or DASH import:** `POST /files/from-url` only imports progressive `http(s)` file URLs. The host must resolve streams to a progressive file first.
- **HLS live streaming, DRM, DASH, or a player UI:** HLS output (experimental, `video-hls`) is on-demand only. Live HLS and LL-HLS, encryption or DRM (AES-128, SAMPLE-AES, FairPlay, Widevine), DASH output, server-side ad insertion, I-frame playlists, hardware encoders, and player UI are out of scope.
- **HLS treated as stable:** HLS output is `experimental` in `docs/agents/capabilities.json` and excluded from the 1.x semver promise. Do not promise it as stable or claim browser playback is tested (HTTP delivery is; browsers are not). Stop when the rollout cannot accept breaking changes in a minor release.
- **HLS without FFmpeg support:** the worker needs FFmpeg 4.2 or newer with the `hls` muxer (fMP4), `libx264`, and `aac`. `filevora doctor` warns `DOCTOR_FFMPEG_HLS`. Audio-only sources fail with `HLS_UNSUPPORTED_SOURCE`. Never download or bundle FFmpeg.
- **HLS bucket CORS cannot be changed:** in redirect mode the player fetches segments from S3. When the bucket CORS cannot allow the player origin, propose `FILEVORA_HLS_SEGMENT_DELIVERY=proxy` and its bandwidth cost; let the user decide.
- **OpenTelemetry SDK on Filevora's behalf:** observability is `experimental`. Filevora uses only the optional peer `@opentelemetry/api`; never install or configure an SDK or exporter inside Filevora options. Ask which backend the user runs and put the setup in the host bootstrap (and in the worker with `--telemetry-setup` / `FILEVORA_TELEMETRY_SETUP`). `filevora doctor` warns `DOCTOR_OTEL_WORKER_SETUP` when traces would break at the queue.
- **Tenant ids or credentials in telemetry:** never enable `FILEVORA_OTEL_RECORD_TENANT` or `FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE` without the user's decision, and never add tokens, signed URLs, object keys, or filenames to custom span attributes. The host's own HTTP instrumentation records `/content/{token}` paths unless redacted ([docs/observability.md](../../../docs/observability.md#redacting-the-hosts-own-instrumentation)).
- **Video editing jobs:** Concatenation, timelines, and non-catalog editing graphs are unsupported.
- **OCR:** `ocr` is `unsupported` and fails with `OCR_NOT_CONFIGURED`.
- **Sending content to Google without consent:** Do not set `FILEVORA_GEMINI_API_KEY` or `FILEVORA_DESCRIBE_FILES=true` without the user's explicit consent to send file derivatives to Gemini.
- **Trusting browser identity fields:** Never read `ownerId` or `tenantId` from a browser request body. Both must come from the host `authenticate` callback.
- **Raw shell or FFmpeg arguments:** Never accept arbitrary shell strings or raw FFmpeg flags from requests. Use built-in presets or catalog transform operations only.
- **Migrating a populated database without showing the plan:** Show the planned tables (`filevora_assets`, `filevora_asset_versions`, `filevora_asset_tags`, `filevora_asset_favorites`, `filevora_asset_embeddings`) before running `npx filevora migrate`.
- **Publishing `filevora`:** Running `pnpm release` or reading/writing `.env.release.local` is a maintainer-only action.
- **Patching `node_modules`:** Never edit files under `node_modules/filevora`; changes are lost on the next install.
- **Legal erasure via trash:** Never use trash/restore retention for a GDPR right-to-erasure (or similar) request. Call permanent delete (`DELETE /files/:fileId?permanent=true`, `files.delete(id, ctx, { permanent: true })`, or `POST /files/:fileId/purge` / `files.purge`).
