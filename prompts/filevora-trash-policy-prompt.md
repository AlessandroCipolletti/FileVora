# Filevora per-request trash policy

`FILEVORA_TRASH_ENABLED` is one value for the process. A host that serves many tenants from one process cannot turn trash on for one tenant and off for another with that variable. Add an optional per-request override. Do not change the default for hosts that omit it.

This is a minor 1.x change. [docs/stability.md](docs/stability.md) already allows new optional fields. Do not ship it as 2.0.

## Do not change

- Hosts that do not send the new fields. `DELETE` still follows `config.trash.enabled` / `FILEVORA_TRASH_ENABLED` (default `false`, so `DELETE` stays permanent). Explicit `POST /files/:id/trash`, restore, purge, and empty trash still work for those hosts, as [ADR 0033](adr/0033-trash-and-restore.md) says today.
- `?permanent=true` and `files.delete(id, ctx, { permanent: true })`. Those stay permanent even when trash is on.
- `purge` and the unpaid-cleanup path. Legal erasure must keep working when trash is off.
- Object keys, quota, and folder behavior.

## Policy fields

Add optional fields to `UploadPolicy` in `packages/filevora/src/types/index.ts`. The HTTP handler already puts that object on `RequestContext.policy` for every route, including delete.

- `trashEnabled?: boolean`
- `trashRetentionDays?: number`

Absent means "use the process config". Present means "this request uses the host value". A host may send `false`. That is not the same as omitting the field.

`trashRetentionDays`, when sent, must be an integer from 1 to 3650, the same range as `FILEVORA_TRASH_RETENTION_DAYS`. Anything else is `INVALID_CONFIG` and does not change the file.

## Delete and the explicit trash routes

`deleteFile` in `packages/filevora/src/server/service.ts` currently decides with `this.config.trash.enabled` only:

```ts
const permanent = opts?.permanent === true || !this.config.trash.enabled;
```

Use `ctx.policy?.trashEnabled` when it is a boolean, and the process config only when the field is absent. `permanent: true` still wins.

When a trash is created, `purge_after` uses `ctx.policy?.trashRetentionDays` when it is set, and `this.config.trash.retentionDays` otherwise.

When `ctx.policy?.trashEnabled === false`:

- `POST /files/:id/trash`, batch trash, restore, and empty trash fail with `TRASH_DISABLED` and do not write.
- `DELETE` without `permanent=true` permanently deletes, the same as the process default.
- `purge` and `permanent=true` still succeed.

When the field is absent, those explicit routes keep working even if `FILEVORA_TRASH_ENABLED` is false. That is the current contract. Do not break it.

Register `TRASH_DISABLED` in the existing error catalog and the generated OpenAPI document. Pick the status the catalog already uses for a feature that is off (`409` if that is the family, otherwise the same status as `FOLDERS_DISABLED` if that code exists). Do not invent a second style.

The worker cleanup of expired trash does not read the flag. Rows already in trash still purge when `purge_after` passes, including after a tenant turns the flag off. Turning trash off does not restore those rows and does not skip their purge.

## Docs and tests

- Changelog under the next minor: optional policy fields, hosts that omit them are unchanged, `FILEVORA_TRASH_ENABLED` is still the process default.
- A short paragraph in `docs/agents/trash.md` and `docs/trash.md`.
- Do not mark a new capability. This is the existing trash feature, with a per-request override.
- Tests: omit the field and `DELETE` still follows the process config. `trashEnabled: true` with process config false makes `DELETE` soft-trash and sets `purge_after` from `trashRetentionDays` when sent. `trashEnabled: false` makes `DELETE` permanent and makes `POST /trash` return `TRASH_DISABLED` without changing the row. `permanent: true` still purges while `trashEnabled` is true. Two tenants in one process can differ on the same `Files` instance.

## Stop

- Do not remove `FILEVORA_TRASH_ENABLED`.
- Do not make explicit trash fail when the policy field is omitted.
- Do not store a per-tenant column inside Filevora. The host sends the value on the request.
