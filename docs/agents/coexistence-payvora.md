# Filevora and Payvora

Filevora and Payvora are independent packages. Filevora does not depend on Payvora, and this repository does not run Payvora's tests.

A host application can install both in one project:

- Packages and binaries stay separate: `filevora` and `payvora`.
- Environment prefixes stay separate: `FILEVORA_*` (plus `REDIS_URL`) and `PAYVORA_*`.
- The same database URL is allowed. Filevora migrates `filevora_*` tables (`filevora_assets`, `filevora_asset_versions`, `filevora_asset_tags`, `filevora_asset_favorites`, `filevora_asset_embeddings`). Payvora migrates `payvora_*` tables. Each SDK manages its own pool.
- Mount each HTTP adapter on its own route prefix (for example `/api/files` for Filevora and `/api/billing` for Payvora).
- Run each worker process separately (`npx filevora worker` and `npx payvora worker run --register ...`).

Do not share signing secrets, webhook secrets, or MCP tool arguments between the two SDKs.
