# ADR 0043: Per-request trash policy

Status: Accepted  
Date: 2026-12-15  
Related: [ADR 0033](0033-trash-and-restore.md), [ADR 0032](0032-stability-policy.md)

## Context

`FILEVORA_TRASH_ENABLED` is one value for the process. A host that serves many tenants from one `Files` instance cannot turn trash on for one tenant and off for another with that variable. [ADR 0033](0033-trash-and-restore.md) keeps the process default `false`, so `DELETE` stays permanent, and keeps explicit trash, restore, purge, and empty-trash available when the host does not say otherwise.

## Decision

`UploadPolicy` gains optional `trashEnabled` and `trashRetentionDays`. The HTTP `policy()` callback already places that object on `RequestContext.policy`. The host sends the value on the request. Filevora does not store a per-tenant trash column.

Absent means the process config. Present means this request uses the host value, including `false`.

`trashRetentionDays`, when sent, is an integer from 1 to 3650, the same range as `FILEVORA_TRASH_RETENTION_DAYS`. Anything else is `INVALID_CONFIG` and does not change the file. When the field is absent, `purge_after` uses `trash.retentionDays`.

`permanent: true` and `purge` stay permanent even when `trashEnabled` is true. When `trashEnabled` is false, `DELETE` without `permanent=true` permanently deletes, and explicit trash, batch trash, restore, and empty-trash return `TRASH_DISABLED` and write nothing. Omitting `trashEnabled` does not disable those explicit routes, even when `FILEVORA_TRASH_ENABLED` is false.

The worker that purges expired trash does not read the flag. Rows already in trash still purge when `purge_after` passes.

## Consequences

Hosts that omit the fields behave as they do under ADR 0033. `FILEVORA_TRASH_ENABLED` stays the process default and is not removed.
