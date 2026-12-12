# TRASH_EXPIRED

The trash retention window for this file has ended.

Category: `storage`. HTTP 410. Retryable: false.

Restore is only allowed while now is before purge_after. After that time the file can only be purged, even if the automatic sweep has not run yet.

- purge_or_wait: Call purge on the file id, or wait for the cleanup loop to permanently delete expired trash.
