# Tenant mapping and authentication

Filevora does not store users, memberships, or roles. The host application authenticates every request and passes a principal to Filevora.

## Principal contract

- `tenantId`: the host workspace, organization, or team id. All asset isolation, object keys (`{tenantHash}/{assetId}_{version}.{ext}`), and queries are scoped to `tenantId`.
- `id`: the signed-in user id (`ownerId` on new assets, and the principal for per-user favorites).

## Rules

- Always supply `authenticate`, `authorize`, and `policy` to `createFilesHandler` (or the framework adapter). There is no default allow.
- Return `null` from `authenticate(request)` for unauthenticated callers; Filevora responds with HTTP 401 (`UNAUTHORIZED`).
- Never read `ownerId` or `tenantId` from the request JSON body or query string. Derive both from the host session or token.
- For in-process server calls (`createFiles()`), pass `{ principal: { id, tenantId } }` as the last argument.
- `policy({ principal, request })` can narrow upload limits (`maxFileBytes`, `allowedMimeTypes`, `ownerId`) per caller; it never widens config limits.
