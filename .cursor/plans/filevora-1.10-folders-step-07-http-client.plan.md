---
name: "Filevora 1.10 Folders — Step 07: HTTP and client"
overview: "Route table, handler dispatch, upload client methods, generated OpenAPI. No hand-written framework routes."
todos:
  - id: routes
    content: "HTTP_ROUTES entries, contents before :id"
    status: completed
  - id: handler
    content: "authorizeAndDispatch calls the Files methods"
    status: completed
  - id: client
    content: "createUploadClient folder, move, and rename methods"
    status: completed
  - id: openapi
    content: "pnpm manifest regenerates OpenAPI from the route table"
    status: completed
isProject: true
---

# Step 07 — HTTP and client

Master: `.cursor/plans/filevora-1.10-folders.plan.md`.

## Route table

Add entries to `HTTP_ROUTES` in `packages/filevora/src/http/route-table.ts`. Copy the shape of `POST /files/:fileId/trash` (method, path, name, operation, auth `principal`, request, response).

Paths and operations are the table in the master plan. Path params must use the names `matchRoute` already copies (`fileId`) plus a new `folderId` if you add it to `MatchedRoute`. Wire `folderId` through `matchPath` the same way as `fileId`.

`GET /folders/contents` must appear before any route that would treat `contents` as `:folderId`. `GET /files/duplicates` is the existing example of that ordering.

Do not edit `packages/filevora/src/frameworks/*` or the Next, Express, Fastify, or Hono adapters. They mount the shared table.

`tenantId` comes from `authenticate`. Ignore `tenantId` on the body if a client sends one. `ownerId` on these bodies is ignored too.

## Handler

`packages/filevora/src/http/index.ts` `authorizeAndDispatch` already authorizes `route.operation` then branches on `route.name`. Add a branch per new name that parses JSON (or query) and calls the service method. Invalid JSON uses the existing body-parse error. Query parsing for `GET /folders` and `GET /files` goes through the parsers from steps 02 and 04. `GET /files` already lists files; only thread the new `parent` query through. Do not change the no-`parent` response shape except the additive `parentId` and `displayName` fields on each item.

`PATCH /files/:id/name` is authorized as `file.rename` and works when folders are off. Folder routes return `FOLDERS_DISABLED` from the service. The handler does not catch that into another code.

Status codes: create `201` if other creates in this file use `201`, otherwise `200` to match the nearest neighbor (`POST /files/:id/trash` is `200`). Pick one and use it in the route-table `response.status`. Delete returns `200` with the reattach counts.

## Client

`packages/filevora/src/client/upload-client.ts`. Add methods that `fetch` the new paths and use the existing error parser (`ERROR_CODES`). No Node built-ins. Suggested names, matching the file's verb style:

- `createFolder`, `listFolders`, `renameFolder`, `moveFolder`, `deleteFolder`, `trashFolder`, `restoreFolder`
- `listFolderContents({ parent?, page?, limit? })`
- `moveFile`, `renameFile`

Extend the existing `list` query type with optional `parent`. Do not add a React component. Do not add a UI.

The browser bundle test in `foundations.test.ts` must still pass. Keep these methods free of `fs`, `path`, `crypto`, and `sharp`.

## OpenAPI

`pnpm manifest` regenerates OpenAPI from `HTTP_ROUTES` and the error catalog (`scripts/build-schemas.ts` via `scripts/generate-manifest.ts`). Run it. Do not hand-edit `packages/filevora/schemas/openapi.json` if the generator owns it. If manifest also rewrites capabilities, leave the capability flag for step 08 and do not set `folders` to `tested` in this step.

## Tests

HTTP tests with `createFilesHandler`, the same shape as `list-filters.test.ts`:

- Folders off: `POST /folders` and `POST /uploads` (or whichever create route the suite uses) with `parentId` return `FOLDERS_DISABLED` and create nothing. `GET /files` and `GET /files/:id` return 200. `PATCH /files/:id/name` renames.
- Folders on: `POST /folders`, `GET /folders?parent=root`, `PATCH` rename, `PATCH` parent, `GET /folders/contents?parent=root`, `PATCH /files/:id/parent`.
- `authorize` that returns true only for an allowlist without `folder.create` gets a forbidden response on `POST /folders`. An authorize that returns true for every operation still succeeds.
- Client `listFolderContents` hits the route. A node test can call the client against the handler if the suite already does that; otherwise call the handler directly and keep the client method a thin fetch covered by a type-level or mocked fetch test. Prefer a real fetch against the handler when a helper exists.

Do not commit.
