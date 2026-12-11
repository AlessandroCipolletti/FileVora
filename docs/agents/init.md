# filevora init

`filevora init` writes a starting point for an application. It does not prompt.

```bash
filevora init --dir . --dry-run --json
filevora init --database-url postgres://user:password@127.0.0.1:5432/app --json
filevora init --framework hono --force
```

Flags:

- `--framework` is `express`, `fastify`, `hono`, `next`, or `node`. When omitted, the command reads `package.json`. Next is chosen over the others, then Fastify, Hono, Express, and plain Node.
- There is one mode: stored metadata, Redis, and S3. Pass `--database-url` when you want that URL in the template.
- `--database-url` is written into the stored env template.
- `--dry-run` prints the files and the migration step and writes nothing.
- `--json` prints the plan as JSON.
- `--force` replaces generated files. Without it, an existing file returns `INIT_EXISTS` and exit code 1.

Generated files:

- `filevora/handler.ts` wires `createFilesHandler` for the detected framework, including the health route.
- `filevora/upload-snippet.ts` is a `createUploadClient` example.
- `.env.filevora.example` lists `FILEVORA_DATABASE_URL`, `REDIS_URL`, and the `FILEVORA_S3_*` settings.

The plan prints the migrate command for the detected package manager. Run `npx filevora migrate`, then `npx filevora worker`.

`filevora init --profile local-s3` still writes a MinIO Compose file and does not start Docker.
