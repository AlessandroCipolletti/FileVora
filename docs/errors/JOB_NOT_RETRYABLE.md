# JOB_NOT_RETRYABLE

This job cannot be retried.

Category: `processing`. HTTP 409. Retryable: false.

Only failed, cancelled, or lost jobs can be retried. Refuse when the file is trashed or purged, the job is still active, or a newer job of the same kind already succeeded.

- check_state: List jobs for the file, restore it if trashed, or call reprocessFile when the preset or tooling changed.
