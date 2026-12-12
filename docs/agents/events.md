# Event log (agent)

Cursor-polled lifecycle outbox as a webhook alternative. Full guide: [docs/events.md](../events.md). ADR: [0035](../../adr/0035-jobs-and-event-log.md).

## Pick the right path

| Host need | What to call |
| --- | --- |
| No public webhook URL | `files.listEvents` / `watchEvents` · `GET /events` · `filevora events tail` |
| Deduplicate with webhooks | Same `eventId` on log row and webhook body |
| Need delivery URLs | Call `getDeliveryUrls` — log payloads never store URLs |
| Consumer was down | `filevora events replay --to <url> --after <cursor>` (fresh URLs; URL safety rules apply) |
| Cursor older than retention | `EVENTS_CURSOR_EXPIRED` (410) — resync from file state, then new cursor |

## Guarantees

At-least-once · ordered per tenant (settle window) · dedupe by event id · authorize `events.read`.

## Do not

- Store signed URLs from webhooks as a substitute for the event log
- Assume bare timestamps or auto-increment ids are safe cursors
- Use bulk replay or cross-tenant tools from end-user app requests
