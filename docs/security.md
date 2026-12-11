# Security model

This is the design the code is required to follow. Items marked current are enforced by tests today.

Current:

- No default-open HTTP handler. `authenticate`, `authorize`, and `policy` are required.
- Managed credentials and cloud mode cannot be selected.
- Error payloads redact secret-like keys and credential patterns and omit stacks.
- Production SQLite metadata requires `FILEVORA_SINGLE_HOST_ACK=true`. Object bytes are S3.
- The browser entry is built without Node modules.
- Private assets are not served from a bare storage path. Downloads use an HMAC `/content` token or, on S3, a presigned URL. Public assets use `/public` and a missing asset card stays private. See [access-control.md](access-control.md).

Tested in this repository:

- Sniffed bytes reject a declared PNG that is not a PNG.
- Object keys reject `..`. Delivery uses HMAC tokens or S3 presigned URLs. Presigned URLs in the emulator test did not contain the secret.
- FFmpeg is spawned with `shell: false` and an allowlisted recipe. Abort and timeout kill the process.
- Webhook HMAC verification rejects an old timestamp, and private or loopback targets are rejected when loopback is not allowed.
- The optional explainer receives a redacted report and cannot replace the error code.

Networked MinIO, Postgres, and MySQL tests run when `FILEVORA_S3_ENDPOINT`, `FILEVORA_POSTGRES_URL`, or `FILEVORA_MYSQL_URL` is set, and they skip with a reason when it is unset. AWS S3 and Cloudflare R2 are not certified. The package is published on npm as `filevora`. Publishing is a maintainer action.
