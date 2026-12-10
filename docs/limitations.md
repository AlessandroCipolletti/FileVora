# Limitations and out-of-scope features

Everything unsupported or out of scope in `filevora` is listed here. Trust [docs/agents/capabilities.json](agents/capabilities.json) as the machine-readable source of truth.

## Infrastructure requirements

- **No filesystem object storage:** `filesystemStorage` is `unsupported`. Object bytes require S3 or MinIO. See [ADR 0023](../adr/0023-stored-s3-redis.md).
- **No Redis-free queue:** `filevora worker` requires BullMQ on `REDIS_URL`. There is no embedded filesystem queue.
- **No serverless-only worker:** Auto-spawning a worker on serverless or edge runtimes fails with `WORKER_UNSUPPORTED_RUNTIME`. A separate long-running `filevora worker` process is required.
- **AWS S3 and Cloudflare R2 are not CI-certified:** Automated networked S3 tests run against MinIO (`pgsty/silo`) and the in-process S3 emulator.

## Product boundaries

- **No hosted account, cloud, or control plane:** `managedProvider`, `billing`, `accounts`, and `hostedControlPlane` are `unsupported`. `provider: "managed"`, `provider: "hybrid"`, `storage.driver: "managed"`, and `processing.mode: "cloud"` throw `FEATURE_NOT_AVAILABLE`.
- **No UI components:** `filevora/react` ships `useUpload` and `useAssetProgress` hooks only. The host app renders all controls.
- **No auth or RBAC:** Filevora does not store users, memberships, or roles. The host supplies `authenticate`, `authorize`, and `policy`, and maps workspaces to `tenantId`.
- **No CDN:** Filevora signs S3 presigned URLs and HMAC `/content/:token` delivery URLs; it does not provision or configure a CDN.

## Processing and import limits

- **No OCR:** `ocr` is `unsupported` and returns `OCR_NOT_CONFIGURED`.
- **No YouTube, HLS, or DASH import:** `POST /assets/from-url` imports progressive `http(s)` file URLs only. Resolve streaming manifests to a progressive file URL in the host first.
- **No video editing graphs:** Concatenation, speed changes, and timeline renders are out of scope.
- **No raw shell or FFmpeg arguments:** Requests may only select built-in presets or allowlisted catalog transform operations.
- **No bulk semantic reindex command:** Changing `FILEVORA_EMBEDDING_MODEL` requires re-running describe (`POST /files/:fileId/describe`) on existing assets.
- **No binary downloads on install:** `ffmpeg`, `pdftoppm`, and `soffice` must be installed on the host when those features are used.
