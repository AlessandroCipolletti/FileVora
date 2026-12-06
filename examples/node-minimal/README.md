# Node example

Minimal Node HTTP server. It uses SQLite metadata, Redis, and MinIO (S3). There is no Filevora account. Run `npx filevora worker` beside this process.

```bash
FILES_ENV=test node --experimental-strip-types examples/node-minimal/server.ts
```

Send `x-user` and `x-tenant` headers. The process prints `listening <port>`. Routes are under `/api/files`.
