# Events Reference

Filevora emits two event shapes: real-time processing progress over SSE (with JSON polling fallback) and optional HTTP completion webhooks.

## Progress SSE (`GET /files/:fileId/progress`)

Consumed with `fetch` so the host `Authorization` header is preserved (see [ADR 0017](../../adr/0017-processing-progress-channel.md)). Pass `Accept: application/json` to poll a single snapshot instead of opening an SSE stream.

Each SSE `data:` frame is a JSON `ProgressEvent`:

```json
{
  "fileId": "file_...",
  "phase": "processing",
  "state": "ready",
  "percentage": 100,
  "etaMs": 0,
  "terminal": true,
  "versions": {
    "_original": { "status": "ready", "url": "https://..." },
    "thumbnail": { "status": "ready", "url": "https://..." }
  }
}
```

- `phase`: `"uploading" | "downloading" | "processing" | "ready" | "failed"`.
- `terminal`: `true` when processing has finished (`ready` or `failed`) and the stream will close.
- `versions`: populated on terminal success when `baseUrl` is available; `_original` is preserved even if a derived encode fails.

## Webhooks

Configure per-upload (`webhook: { url, secret? }`) or globally. Payloads are signed with HMAC-SHA256 when `secret` is set. Loopback targets are blocked in `production` unless explicitly allowed.

- `asset.ready` — processing completed and variants are published.
- `asset.failed` — processing failed (includes a safe catalog error code; never raw stack traces or secrets).
- `description.ready` / `description.failed` — optional Gemini description completed or failed (never changes the asset's `processingState`).
