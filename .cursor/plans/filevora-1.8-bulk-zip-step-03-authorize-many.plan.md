---
name: "Filevora 1.8 Bulk/ZIP — Step 03: authorizeMany"
overview: "bulk.* request gate, per-item authorize, optional authorizeMany batch callback on FilesHandlerOptions."
todos:
  - id: handler-type
    content: "authorizeMany? on FilesHandlerOptions + McpHandlerOptions passthrough"
    status: pending
  - id: bulk-auth
    content: "Integrate into bulk engine before each item; FORBIDDEN skips item"
    status: pending
  - id: http-stub
    content: "Internal authorize helper used later by HTTP (no routes required)"
    status: pending
  - id: tests
    content: "bulk-authorize.test.ts — bulk deny, per-item deny, authorizeMany parity"
    status: pending
isProject: true
---

# Step 03 — authorizeMany

## Handler option

```ts
authorizeMany?: (input: {
  principal: Principal;
  operation: FileOperation;
  files: FileRecord[];
  request?: Request;
}) => Promise<Record<string, boolean>>; // fileId → allowed
```

When present, bulk engine batches loaded `FileRecord`s (chunked, e.g. 100) and merges decisions. When absent, call existing per-item `authorize` with each file.

## Bulk-level gate

Before processing: `authorize({ operation: 'bulk.<op>', file: null })` — false → whole request `FORBIDDEN`.

Service layer accepts optional `authorize`/`authorizeMany` injected from handler when called via HTTP; direct SDK tests pass mock authorize in `createFiles` test harness.

## Purge / filter

Enforce prompt rules in engine (not auth): filter purge requires `expectedCount`; MCP not in this step.

## Tests

`bulk-authorize.test.ts` — prompt item 3.

## Done when

Bulk sync respects both gates; denied items skipped with `FORBIDDEN` in result.