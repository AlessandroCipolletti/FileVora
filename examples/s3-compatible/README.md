# s3-compatible

Uploads through the SDK API and reads the original back through its delivery URL. The bytes go to an S3-compatible bucket. This recipe does not start an HTTP server.

## Recipe check

Without `FILEVORA_S3_ENDPOINT`, the recipe uses the in-process S3 emulator and synchronous processing. No Docker, Redis, or MinIO is needed:

```bash
node --experimental-strip-types examples/s3-compatible/run.ts
```

With `FILEVORA_S3_ENDPOINT`, it uses that endpoint, `REDIS_URL` for the queue, and a worker spawned on demand:

```bash
FILEVORA_S3_ENDPOINT=http://127.0.0.1:9000 \
FILEVORA_S3_BUCKET=filevora-recipes \
FILEVORA_S3_ACCESS_KEY_ID=local \
FILEVORA_S3_SECRET_ACCESS_KEY=localpassword \
FILEVORA_S3_REGION=us-east-1 \
FILEVORA_S3_FORCE_PATH_STYLE=true \
REDIS_URL=redis://127.0.0.1:6379 \
node --experimental-strip-types examples/s3-compatible/run.ts
```

The bucket must exist. Create it with your S3 tooling. Both modes print `{"ok":true,"recipe":"s3-compatible"}`.
