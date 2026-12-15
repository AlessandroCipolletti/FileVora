# Step 02 — Storage & migration (1.9.0)

## Decision (implement per ADR 0041)

Prefer **`filevora_contents.placeholder_json`** (nullable TEXT/JSON) so deduped assets share one placeholder; fallback: columns on `filevora_assets` if ADR picks row-level.

JSON shape (compact):

```json
{"v":1,"thumbhash":"...","blurhash":"...","dominantColor":"#rrggbb","isDark":true,"textColor":"#ffffff","palette":[{"color":"#..","weight":0.4}],"width":4032,"height":3024,"aspectRatio":1.3333,"source":"original"}
```

## Tasks

- Extend `metadata/host-schema.ts` + dialect SQL; `filevora migrate` idempotent.
- Read/write helpers in `server/dedup.ts` or `placeholders/store.ts`: get/set by `content_id`, merge with asset row in `toRecord`.
- `pnpm schema:check` + upgrade test (sqlite → new column).
- Type: `FileRecord.placeholder?: Placeholder | null` in `types/index.ts` (types only; wire in step 05).

## Done when

- Migration applies on sqlite/pg/mysql test paths; round-trip unit test for store helper.