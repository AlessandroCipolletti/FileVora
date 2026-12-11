# Direct S3 upload and CORS

Direct upload lets a browser `PUT` bytes straight to S3/MinIO while Filevora still validates the object and runs the processing pipeline.

## Flow

1. `POST /uploads/direct` with `{ filename, mimeType, bytes, mode? }`.
   - `mode` is `single` or `multipart` (defaults to `multipart` at or above `FILEVORA_S3_MULTIPART_THRESHOLD_BYTES`, default 16 MiB).
   - Single mode returns `{ url, headers }`; multipart mode returns `{ uploadId, partSize, parts }`.
2. Client `PUT`s the bytes directly to the signed URL(s) (or uses `client.uploadDirect(file, ...)` from `filevora/client`).
3. `POST /uploads/direct/:sessionId/complete` with `{}` (single) or `{ parts: [{ partNumber, etag }] }` (multipart).
   - Filevora heads the object, verifies byte length and sniffed MIME type, applies `FILEVORA_EXIF_STRIP`, runs `FILEVORA_MALWARE_SCAN` if enabled, and enqueues the configured preset.

## Required bucket CORS

The S3/MinIO bucket must allow the browser origin and expose `ETag`, otherwise multipart completion fails because the browser cannot read part ETags:

```json
{
  "AllowedOrigins": ["https://app.example"],
  "AllowedMethods": ["GET", "PUT", "POST", "HEAD"],
  "AllowedHeaders": ["*"],
  "ExposeHeaders": ["ETag"]
}
```
