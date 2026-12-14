# CLI Reference

Invoke via `npx filevora <command>` (binary: `packages/filevora/bin/filevora.js`). Structured JSON outputs conform to [`schemas/cli-output.schema.json`](../../schemas/cli-output.schema.json).

## Commands

| Command | Purpose |
| --- | --- |
| `filevora init [--dry-run] [--apply] [--json]` | Inspect the host project and scaffold Filevora wiring (`--dry-run` previews without writing). |
| `filevora migrate [--json]` | Apply the host database schema (`filevora_assets`, `filevora_asset_versions`, `filevora_asset_tags`, `filevora_asset_favorites`, `filevora_asset_embeddings`, `filevora_jobs`, `filevora_events`) to `FILEVORA_DATABASE_URL`. 1.4.0 adds the nullable column `filevora_asset_versions.metadata_json` (experimental HLS package details); existing rows keep `NULL`. Always migrates, also when `FILEVORA_AUTO_MIGRATE=false` (that variable only turns off the migration at startup). Until the column exists, 1.4.0 reads files without it and only HLS publishing fails with `INVALID_CONFIG`. |
| `filevora doctor [--json]` | Check Node version, config, S3 round trip, database tables, Redis/BullMQ, FFmpeg/Poppler/LibreOffice binaries, signing secret, and optional features. Exits non-zero when `ok: false`. Schema: [`schemas/diagnostics.schema.json`](../../schemas/diagnostics.schema.json). |
| `filevora worker [--once] [--max-jobs=N] [--max-idle-ms=M] [--config=path] [--telemetry-setup=module]` | Start the BullMQ processing worker against `REDIS_URL`, `FILEVORA_DATABASE_URL`, and `FILEVORA_S3_*`. `--telemetry-setup` (experimental) imports the host's OpenTelemetry setup module before anything else and flushes its providers before exit (2 s cap). It accepts a path relative to the working directory, an absolute path, or a `file:` URL, not a package name; `FILEVORA_TELEMETRY_SETUP` does the same and the flag wins. A missing or throwing module exits 1 and never starts a worker without it; the error names the module by file name only. Restart the worker after changing the setup. `SIGTERM`/`SIGINT` stop the worker gracefully: the active job finishes, telemetry is flushed, and the process exits 0; a second signal exits at once. Only the flag and `FILEVORA_TELEMETRY_SETUP` trigger the import (not `FILEVORA_OTEL_ENABLED` or a `--config` file); do not also preload it with `NODE_OPTIONS`. See [docs/observability.md](../observability.md#worker-setup). |
| `filevora manifest [--json]` / `filevora capabilities [--json]` | Print the embedded capability manifest (`capabilities.json`). |
| `filevora config validate [--json]` | Validate configuration and environment variables without starting a server or worker. |
| `filevora cleanup [--dry-run] [--json]` | Run the retention sweep against expired/unused assets (`--dry-run` previews deletions). Scoped to one tenant (`--tenant`, default `tenant`). Without `--dry-run` it also deletes that tenant's stale HLS packages (experimental) that an interrupted publish left behind (older than 1 hour, not the current package, no active job for the file); the report adds `hlsPackagesDeleted`. |
| `filevora trash purge-expired [--dry-run] [--json]` | Permanently delete trashed files whose `purge_after` has elapsed for one tenant (`--tenant`, default `tenant`). Does not run retention max-age/unused. |
| `filevora trash stats --json` | Print trash counts and bytes per tenant. Pass `--tenant` to scope to one tenant; omit it to include every tenant. |
| `filevora usage --tenant <id> [--owner <id>] [--json]` | Print a `UsageReport` for one tenant (optional owner scope). Schema: [`schemas/usage-report.schema.json`](../../schemas/usage-report.schema.json). |
| `filevora usage --all [--json]` | Stream one `UsageReport` per line (NDJSON) for every tenant that has files, paginated so large estates stay out of memory. |
| `filevora jobs list --tenant <id> [--state] [--type] [--json]` | List durable job rows for a tenant. |
| `filevora jobs retry <jobId> --tenant <id> [--json]` | Retry one failed/cancelled/lost job (new job with `retry_of`). |
| `filevora jobs retry --failed --tenant <id> [--type] [--error-code] [--since] [--dry-run] [--limit] [--json]` | Bulk retry matching jobs for one tenant. |
| `filevora jobs retry --failed --all-tenants […]` | Operator-only cross-tenant bulk retry. |
| `filevora jobs cancel <jobId> --tenant <id> [--json]` | Cancel a queued/running job. |
| `filevora reprocess <fileId> --tenant <id> [--only-failed\|--all-versions] [--describe] [--preset <name>] [--json]` | Re-run processing for a file. By default (`--only-failed`, `onlyFailed: true`) ready versions are kept; `--all-versions` (`onlyFailed: false`) rebuilds them too. `--preset video-hls` adds an HLS package (experimental) next to the file's versions; the file's preset stays. |
| `filevora hls inspect <fileId> --tenant <id> [--json]` | Experimental. Print the file's HLS package metadata: package id, segment length and format, audio mode, segment count, total bytes, duration, and one line per rendition. No URLs or storage keys. `--json` prints `HlsInfo` (pretty-printed); without it, a short human summary (not JSON). Exit 1 with `NOT_FOUND` when the file has no ready package, and with `FILE_NOT_FOUND` when the file does not exist in that tenant; exit 2 for missing arguments. See [docs/hls.md](../hls.md). |
| `filevora events tail --tenant <id> [--after] [--types] [--json]` | Follow the event log (long poll). |
| `filevora events replay --tenant <id> --to <url> --after <cursor> [--secret] [--json]` | Re-send logged events with fresh URLs (opt-in; webhook URL safety applies). |
| `filevora mcp` | Start the stdio MCP server for coding agents (newline-delimited JSON-RPC; exits 0 when stdin closes or on SIGINT/SIGTERM). Needs the optional peer `@modelcontextprotocol/server` (`^2.5.0`); without it, or with an older version, it prints an install hint and exits 1. MCP exposes trash only as a `list_files` `trashed` filter — never purge or empty-trash tools. Read tools: `get_usage`, `list_jobs`, `get_job`, `list_events`, and `retry_job` when tenant context exists, plus the experimental read-only `get_hls_info`. Never bulk retry or replay. |
| `filevora --help` / `filevora --version` | Print CLI usage or the installed package version. |

## Exit codes

- `0`: Command succeeded (and for `doctor`, `ok: true`).
- `1`: Configuration, environment, or runtime check failed (with `--json`, outputs `{ ok: false, error: { code, message, ... } }` or a doctor report with `ok: false`).
