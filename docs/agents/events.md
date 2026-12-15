# Event log (agent)

Cursor-polled lifecycle outbox as a webhook alternative. Full guide: [docs/events.md](../events.md). ADR: [0035](../../adr/0035-jobs-and-event-log.md).

## Pick the right path

| Host need | What to call |
| --- | --- |
| No public webhook URL | `files.listEvents` / `watchEvents` · `GET /events` (long poll) · `GET /events/stream` (SSE, resumes from `Last-Event-ID`) · `filevora events tail` |
| Deduplicate with webhooks | Same `eventId` on log row and webhook body |
| Need delivery URLs | Call `getDeliveryUrls` — log payloads never store URLs |
| Consumer was down | `filevora events replay --to <url> --after <cursor>` (fresh URLs; URL safety rules apply) |
| Cursor older than retention | `EVENTS_CURSOR_EXPIRED` (410) — resync from file state, then new cursor |

## Guarantees

At-least-once · ordered per tenant (settle window) · dedupe by event id · authorize `events.read` (also for the SSE stream). Terminal job events commit in the same transaction as the job row (and the file row where the worker owns it); see the call-site table in the full guide.

Rows written during an MCP tool call (experimental MCP data tools) carry `payload.via: "mcp"`; webhook bodies never do ([details](../events.md#events-written-through-mcp)).

Events are always written (webhook or not). When webhooks are configured, delivery is driven from the outbox; failures show up as `webhook` jobs. Retention: `FILEVORA_EVENTS_RETENTION_DAYS` (default 7). `filevora doctor` reports log size and oldest age.

Folder names (`folder.created`, `folder.renamed`, `folder.moved`, `folder.trashed`, `folder.restored`, `folder.deleted`) and `file.moved` / `file.renamed` are event-log only. Payloads are ids. Unknown names stay safe to ignore. See [docs/events.md](../events.md#folders-110).

## Do not

- Store signed URLs from webhooks as a substitute for the event log
- Assume bare timestamps or auto-increment ids are safe cursors
- Use bulk replay or cross-tenant tools from end-user app requests
