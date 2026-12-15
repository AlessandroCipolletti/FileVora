# Placeholders (agent)

Full guide: [docs/placeholders.md](../placeholders.md). ADR: [0041](../../adr/0041-image-video-placeholders.md).

## Pick the right path

| Host need | What to call |
| --- | --- |
| Grid / carousel blur before bytes load | Read `placeholder` on `list`, `get`, `getMany`, search, progress, webhooks, events |
| Decode in the browser | `filevora/client/placeholders` (`placeholderToDataURL`, `placeholderStyle`) |
| React skeleton | `usePlaceholder` from `filevora/react` (no bundled markup) |
| Backfill legacy files | `filevora placeholders backfill` or `reprocessFile({ placeholdersOnly: true })` |
| Disable hashes, keep color | `placeholders.formats: []` with `dominantColor: true` |

## Stop conditions

- Do not expect `placeholder` on `/content` or `/public` delivery responses — metadata only ([security.md](../security.md)).
- MCP `get_file` / `list_files` expose colors and dimensions; hash strings may be omitted from MCP projections.
- Never log ThumbHash, BlurHash, or dominant-color values in application logs or custom telemetry ([observability.md](../observability.md)).
- Encoder failure never fails the file; `placeholder` stays `null`.

## Observability (experimental)

When OpenTelemetry is enabled, placeholder work emits `filevora.processing.placeholder` and records `filevora.placeholder.duration` plus `filevora.processing.step.duration{filevora.processing.step="placeholder"}`. Metrics carry `filevora.outcome` only.