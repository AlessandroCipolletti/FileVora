# Completion webhooks

Webhooks are optional. Leave `FILEVORA_WEBHOOK_URL` unset and the SDK only reports progress over SSE.

Set the URL and secret in the environment, or pass `webhook: { url, secret }` on an upload session, `POST /files/from-url`, or `POST /files/:fileId/transform`. A per-request URL overrides the environment URL. The secret falls back to `FILEVORA_WEBHOOK_SECRET`. The secret is stored for delivery and is omitted from asset responses.

Events:

- `upload.completed` when the original is stored and accepted
- `processing.completed` or `processing.failed` when encoding finishes
- `transform.completed` when a transform finishes
- `description.completed` or `description.failed` when a requested description finishes. Only assets that asked for a description send them. They can arrive before `processing.completed`.
- `file.trashed` when a file enters trash (user, DELETE with trash enabled, or retention grace). Body may include `trashReason` and `purgeAfter`.
- `file.restored` when a file leaves trash.
- `file.purged` when a trashed file is permanently deleted (purge, empty trash, or the automatic sweep). Body may include `trashReason` and `purgeAfter`.

Ignore unknown event types. New event names are additive in minor releases. `folder.created`, `folder.renamed`, `folder.moved`, `folder.trashed`, `folder.restored`, `folder.deleted`, `file.moved`, and `file.renamed` are event-log names. Their payloads carry ids only. Unknown names stay safe to ignore. See [docs/events.md](../events.md#folders-110).

The JSON body (`WebhookBody`, validated by `schemas/webhook-body.schema.json`) extends the terminal `ProgressEvent` (`schemaVersion: 1`, `fileId`, `phase`, `state`, `percentage`, `terminal`, and `versions` with URLs) with:

- `schemaVersion`: `1`
- `eventId`: unique id (`evt_...`) generated once per event for idempotent consumers across retries
- `event`: event type, matching the `X-Filevora-Event` header
- `timestamp`: ISO-8601 UTC timestamp when the event was created
- `parentId`: optional folder id on file events, or `null` at the root. `schemaVersion` stays `1`.
- `trashReason` / `purgeAfter`: optional on trash lifecycle events

An asset that asked for a description also has `description: { status, terminal, errorCode? }`. `errorCode` is the constant `DESCRIPTION_FAILED`, never the provider message.

Each request is signed. `X-Filevora-Timestamp` is unix seconds. `X-Filevora-Signature` is `sha256=` plus HMAC-SHA256 of `timestamp + "." + rawBody` using the webhook secret. `verifyWebhookSignature({ secret, body, timestamp, signature })` from `filevora/server` checks both headers against the raw body and rejects timestamps more than 300 seconds away (`toleranceSeconds`).

Delivery is a BullMQ job on the processing queue. It retries with the queue's exponential backoff. A 4xx response is not retried. A 5xx response is.

Targets use the same SSRF checks as URL import: http or https, no credentials, no private, link-local, or metadata addresses. `FILEVORA_WEBHOOKS_ALLOW_LOOPBACK=true` (the default outside production) allows `localhost`, `127.0.0.1`, and `::1` on any port. That opt-in does not allow other private addresses, and it does not apply to URL-import redirects.
