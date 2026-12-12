# CLI Reference

Invoke via `npx filevora <command>` (binary: `packages/filevora/bin/filevora.js`). Structured JSON outputs conform to [`schemas/cli-output.schema.json`](../../schemas/cli-output.schema.json).

## Commands

| Command | Purpose |
| --- | --- |
| `filevora init [--dry-run] [--apply] [--json]` | Inspect the host project and scaffold Filevora wiring (`--dry-run` previews without writing). |
| `filevora migrate [--json]` | Apply the host database schema (`filevora_assets`, `filevora_asset_versions`, `filevora_asset_tags`, `filevora_asset_favorites`, `filevora_asset_embeddings`) to `FILEVORA_DATABASE_URL`. |
| `filevora doctor [--json]` | Check Node version, config, S3 round trip, database tables, Redis/BullMQ, FFmpeg/Poppler/LibreOffice binaries, signing secret, and optional features. Exits non-zero when `ok: false`. Schema: [`schemas/diagnostics.schema.json`](../../schemas/diagnostics.schema.json). |
| `filevora worker` | Start the BullMQ processing worker against `REDIS_URL`, `FILEVORA_DATABASE_URL`, and `FILEVORA_S3_*`. |
| `filevora manifest [--json]` / `filevora capabilities [--json]` | Print the embedded capability manifest (`capabilities.json`). |
| `filevora config validate [--json]` | Validate configuration and environment variables without starting a server or worker. |
| `filevora cleanup [--dry-run] [--json]` | Run the retention sweep against expired/unused assets (`--dry-run` previews deletions). |
| `filevora trash purge-expired [--dry-run] [--json]` | Permanently delete trashed files whose `purge_after` has elapsed for one tenant (`--tenant`, default `tenant`). Does not run retention max-age/unused. |
| `filevora trash stats --json` | Print trash counts and bytes per tenant. Pass `--tenant` to scope to one tenant; omit it to include every tenant. |
| `filevora usage --tenant <id> [--owner <id>] [--json]` | Print a `UsageReport` for one tenant (optional owner scope). Schema: [`schemas/usage-report.schema.json`](../../schemas/usage-report.schema.json). |
| `filevora usage --all [--json]` | Stream one `UsageReport` per line (NDJSON) for every tenant that has files, paginated so large estates stay out of memory. |
| `filevora mcp` | Start the stdio MCP server for coding agents. MCP exposes trash only as a `list_files` `trashed` filter — never purge or empty-trash tools. Read-only `get_usage` when tenant context exists. |
| `filevora --help` / `filevora --version` | Print CLI usage or the installed package version. |

## Exit codes

- `0`: Command succeeded (and for `doctor`, `ok: true`).
- `1`: Configuration, environment, or runtime check failed (with `--json`, outputs `{ ok: false, error: { code, message, ... } }` or a doctor report with `ok: false`).
