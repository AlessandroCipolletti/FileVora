# Stop conditions

Stop and tell the user when the request requires any of these:

- **No Redis or no worker process (serverless or edge only):** Filevora requires BullMQ on `REDIS_URL` and a separate `filevora worker` process. Auto-spawning a worker on serverless/edge fails with `WORKER_UNSUPPORTED_RUNTIME`.
- **No S3-compatible storage:** `filesystemStorage` is `unsupported`. `createFiles` throws `INVALID_CONFIG` without an S3 or MinIO bucket.
- **UI components, hosted account, billing, or CDN:** Filevora is a headless self-hosted SDK and does not ship hosted accounts, billing, or a managed cloud provider.
- **YouTube, HLS, or DASH import:** `POST /files/from-url` only imports progressive `http(s)` file URLs. The host must resolve streams to a progressive file first.
- **Video editing jobs:** Concatenation, timelines, and non-catalog editing graphs are unsupported.
- **OCR:** `ocr` is `unsupported` and fails with `OCR_NOT_CONFIGURED`.
- **Sending content to Google without consent:** Do not set `FILEVORA_GEMINI_API_KEY` or `FILEVORA_DESCRIBE_FILES=true` without the user's explicit consent to send file derivatives to Gemini.
- **Trusting browser identity fields:** Never read `ownerId` or `tenantId` from a browser request body. Both must come from the host `authenticate` callback.
- **Raw shell or FFmpeg arguments:** Never accept arbitrary shell strings or raw FFmpeg flags from requests. Use built-in presets or catalog transform operations only.
- **Migrating a populated database without showing the plan:** Show the planned tables (`filevora_assets`, `filevora_asset_versions`, `filevora_asset_tags`, `filevora_asset_favorites`, `filevora_asset_embeddings`) before running `npx filevora migrate`.
- **Publishing `filevora`:** Running `pnpm release` or reading/writing `.env.release.local` is a maintainer-only action.
- **Patching `node_modules`:** Never edit files under `node_modules/filevora`; changes are lost on the next install.
- **Legal erasure via trash:** Never use trash/restore retention for a GDPR right-to-erasure (or similar) request. Call permanent delete (`DELETE /files/:fileId?permanent=true`, `files.delete(id, ctx, { permanent: true })`, or `POST /files/:fileId/purge` / `files.purge`).
