# BULK_SELECTION_CHANGED

The filter snapshot no longer matches expectedCount. No files were changed.

Category: `config`. HTTP 409. Retryable: false.

Bulk filter selections require an exact expectedCount guard before mutation.

- refresh_count: Re-list the files, update expectedCount, and retry the bulk request.

