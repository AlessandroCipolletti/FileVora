# WEBHOOK_DELIVERY_FAILED

The webhook endpoint did not accept the delivery.

Category: `processing`. HTTP 502. Retryable: true.

A webhook job could not POST to its target: the endpoint was unreachable, timed out, or answered with a non-2xx status. 5xx, 429, and network errors retry with backoff; other 4xx answers fail at once. The event itself is already in the event log.

- fix_endpoint: Make the endpoint answer 2xx, then retry the webhook job with retryJob, or replay the logged events with filevora events replay.

