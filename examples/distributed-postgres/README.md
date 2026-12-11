# distributed-postgres

Postgres metadata, a Redis (BullMQ) queue, and S3 bytes. The app enqueues processing jobs and never spawns a worker (`provider: "distributed"`, `processing.mode: "distributed"`, `spawn: "never"`).

In production, run `npx filevora worker` as its own process. This recipe runs the same worker loop in the same process so one command exercises the whole path.

## Requirements

No zero-infrastructure path: Postgres has to be running. The recipe needs:

- `FILEVORA_DATABASE_URL` as a `postgres://` or `postgresql://` URL
- `REDIS_URL`
- `FILEVORA_S3_ENDPOINT`, `FILEVORA_S3_BUCKET` (must exist), `FILEVORA_S3_ACCESS_KEY_ID`, `FILEVORA_S3_SECRET_ACCESS_KEY`

`pnpm run recipes` skips this recipe when those are missing and prints the reason. Set `RECIPES_REQUIRE_SERVICES=1` to fail instead. CI does that.

## Run it locally

```bash
pnpm services:up
FILEVORA_DATABASE_URL=postgres://filevora:filevora@127.0.0.1:15432/filevora \
REDIS_URL=redis://127.0.0.1:16379 \
FILEVORA_S3_ENDPOINT=http://127.0.0.1:19000 \
FILEVORA_S3_BUCKET=filevora-recipes \
FILEVORA_S3_ACCESS_KEY_ID=local \
FILEVORA_S3_SECRET_ACCESS_KEY=localpassword \
FILEVORA_S3_REGION=us-east-1 \
FILEVORA_S3_FORCE_PATH_STYLE=true \
node --experimental-strip-types examples/distributed-postgres/run.ts
```

Create the bucket once with an S3 client (CI does this with `@aws-sdk/client-s3`). Prints `{"ok":true,"recipe":"distributed-postgres"}`. Stop the services with `pnpm services:down`.
