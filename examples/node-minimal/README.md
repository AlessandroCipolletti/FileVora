# node-minimal

Minimal Node HTTP host. Metadata is SQLite through `FILEVORA_DATABASE_URL` (`sqlite://` plus a file path). Jobs use Redis. Object bytes use S3 or MinIO. There is no Filevora account. Run `npx filevora worker` beside this process.

## Recipe check (no services)

```bash
node --experimental-strip-types examples/node-minimal/server.ts --check
```

`--check` uses the zero-infrastructure harness from `filevora/testing`, uploads a PNG over HTTP, waits for processing, fetches the original, and prints `{"ok":true,"recipe":"node-minimal"}`.

## Run the server

`packages/filevora/test/upload-storage.test.ts` starts an in-process S3 emulator for this server. That test skips when `REDIS_URL` is unset.

```bash
FILEVORA_DATABASE_URL=sqlite://./.files/host.sqlite \
REDIS_URL=redis://127.0.0.1:6379 \
FILEVORA_S3_ENDPOINT=http://127.0.0.1:9000 \
FILEVORA_S3_BUCKET=filevora \
FILEVORA_S3_ACCESS_KEY_ID=minio \
FILEVORA_S3_SECRET_ACCESS_KEY=minio-secret \
node --experimental-strip-types examples/node-minimal/server.ts
```

Send `x-user` and `x-tenant` headers. The process prints `listening <port>`. Routes are under `/api/files`. `PORT` picks the port (default: ephemeral).
