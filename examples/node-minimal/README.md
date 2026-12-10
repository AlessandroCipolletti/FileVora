# Node example

Minimal Node HTTP server. Metadata is SQLite through `FILEVORA_DATABASE_URL` (`sqlite://` plus a file path). Jobs use Redis. Object bytes use S3 or MinIO. There is no Filevora account. Run `npx filevora worker` beside this process.

`packages/filevora/test/upload-storage.test.ts` starts an in-process S3 emulator for this server. That test skips when `REDIS_URL` is unset.

```bash
FILEVORA_DATABASE_URL=sqlite://./.files/host.sqlite \
REDIS_URL=redis://127.0.0.1:6379 \
FILES_S3_ENDPOINT=http://127.0.0.1:9000 \
FILES_S3_BUCKET=filevora \
FILES_S3_ACCESS_KEY_ID=minio \
FILES_S3_SECRET_ACCESS_KEY=minio-secret \
node --experimental-strip-types examples/node-minimal/server.ts
```

Send `x-user` and `x-tenant` headers. The process prints `listening <port>`. Routes are under `/api/files`.
