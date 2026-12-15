# BULK_TOO_LARGE

The bulk selection exceeds bulk.maxItems for this server.

Category: `quota`. HTTP 413. Retryable: false.

The resolved id list is longer than bulk.maxItems.

- narrow_selection: Use a smaller id list or tighter filter, or run multiple bulk jobs.
- raise_limit: Raise FILEVORA_BULK_MAX_ITEMS if policy allows.

