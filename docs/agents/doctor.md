# filevora doctor

`filevora doctor --json` checks the process that would run Filevora. Exit code is 1 when any required check fails.

Each check has `id`, `status` (`pass`, `fail`, or `warn`), `code`, `explanation`, and `fix`.

| Check | What it does |
| --- | --- |
| `config` | Validates the resolved configuration. |
| `mode` | Reports stored metadata and the database driver. |
| `storage` | Writes, reads, and deletes a probe object in the S3 bucket. |
| `metadata` | Connects and reads `filevora_assets`. |
| `redis` | Pings Redis and reads the BullMQ queue. An unset URL fails with `DOCTOR_REDIS_UNSET`. |
| `ffmpeg` / `ffprobe` | Looks for both binaries. |
| `scanner` | When `FILEVORA_MALWARE_SCAN=clamav`, opens a TCP connection to clamd. |
| `webhook` | Checks that a configured URL has a secret and passes the URL-import SSRF rules. |
| `signing` | Warns `DOCTOR_SIGNING_SECRET` when visibility is private and `FILEVORA_SIGNING_SECRET` is unset. |
| `trash` | Reports whether trash is enabled and the retention days. |
| `trash-cleanup` | Warns `DOCTOR_TRASH_CLEANUP` when trash is enabled but this process will not auto-run the cleanup loop (distributed / no autosspawn). |
| `trash-expired-backlog` | Counts expired trash waiting for purge; warns `DOCTOR_TRASH_EXPIRED_BACKLOG` when the backlog is large or stale. |

`runDoctor` from `filevora/server` is not a public export. Import it from the package diagnostics through the CLI, or mount the health route:

```ts
const handler = createFilesHandler({
  files,
  health: true,
  authenticate,
  authorize,
  policy,
});
```

`GET /health` returns the same JSON. Pass `{ path: '/ready' }` to move it. The route does not require a principal. A required failure responds with HTTP 503.
