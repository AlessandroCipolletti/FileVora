# Step 05 — API exposure (1.9.0)

## Surfaces

- `get`, `getMany`, `POST /files/batch`, `list`, semantic search hits — single query (no N+1).
- Webhooks: `upload.completed` / `processing.completed` bodies; event log payloads (1.3).
- **MCP:** `get_file`, `list_files` — `dominantColor`, `aspectRatio`, dimensions; hashes only if projection allows.
- **Archive manifest** (1.8): optional `placeholder` on each entry when cheap.

## HTTP / OpenAPI

- Route table unchanged; schemas: `FileRecord`, progress event, webhook bodies in `schemas/` + manifest generator.

## Privacy

- No placeholder on unauthenticated private delivery; document in `docs/security.md`.

## Tests

- `placeholders-api.test.ts`: list includes field; private file not leaked on public routes; MCP projection policy.

## Done when

- OpenAPI/schema checks pass; doc-honesty tests updated.