# EVENTS_CURSOR_EXPIRED

The event cursor is older than the retention window.

Category: `storage`. HTTP 410. Retryable: false.

Event-log rows older than `events.retentionDays` are pruned. Resynchronize from current file state instead of continuing from this cursor.

- resync: List current files (and trash if needed), store a fresh cursor from `listEvents` without `after`, then resume polling.
