---
name: "Filevora 1.13 Smart crop — Step 05: config, doctor, metadata"
overview: "Environment variables, doctor report, focus_json column, and public crop and focus fields. Default remains off."
todos:
  - id: config
    content: "Zod, env map, JSON schema, sample env, safe-defaults line"
    status: completed
  - id: column
    content: "focus_json migration and schema sha"
    status: completed
  - id: public
    content: "FileVersionInfo.crop, FileRecord.focus, failed variant projection"
    status: completed
  - id: doctor
    content: "smart-crop doctor check"
    status: completed
isProject: false
---

# Step 05 — Config, doctor, and public metadata

Master: `.cursor/plans/filevora-1.13-smart-crop.plan.md`, sections Config and Public metadata.

Wire `publishMediaLibrary` / `publishImagePreset` to `ResolvedConfig.smartCrop` from the worker. The explicit `SmartCropRunOptions` argument from step 04 may remain for tests, but production call sites use the resolved config. When the resolved flag is false, the call is the same as omitting the argument.

## Config

In `packages/filevora/src/config/schema.ts` and `load.ts`:

- Add the `smartCrop` object from the master plan table.
- `FILEVORA_SMART_CROP_ENABLED` uses the existing `boolString` helper.
- `FILEVORA_SMART_CROP_RATIO_SET` accepts only `16:9` and `4:3`. The `INVALID_CONFIG` message names both.
- `FILEVORA_SMART_CROP_MIN_TRIM` is a number from 0 to 0.6. Default 0.25.
- `FILEVORA_SMART_CROP_DETECTOR` uses `parseDetectorList` from step 02. Default `smartcrop,attention`.
- `FILEVORA_SMART_CROP_VERSIONS` uses the `preset=A,B;preset=C` form. Unset means `media-library` → `HD,SD` and `web-optimized` → `hd,thumbnail`.
- `FILEVORA_SMART_CROP_USE_DESCRIPTIONS` defaults false. It does not call Gemini in this step.

`smartCrop.detector` on `createFiles` options accepts the string form. The function form is step 06. Do not put a function in the Zod object yet if that breaks `scripts/build-schemas.ts`. A string is enough here.

Update:

- `.env.example`
- `packages/filevora/src/cli/init-app.ts` template with the flag `false` and a one-line comment
- `docs/configuration.md` with one short paragraph: default off, twins appear only after migrate plus the flag
- `docs/stability.md` safe-defaults table: `FILEVORA_SMART_CROP_ENABLED=false`
- `packages/filevora/test/config-surface.test.ts` `SAMPLE_ENV_VALUES` for every new key

Run `pnpm manifest` so `schemas/config.schema.json` and `packages/filevora/schemas/config.schema.json` gain the keys. Fix the generator if it drops them. Do not hand-edit those JSON files.

## Column

`packages/filevora/src/metadata/host-schema.ts`: add nullable `focus_json` text on `filevora_assets` for a fresh install. Comment that 1.13.0 adds it (ADR 0044).

`packages/filevora/src/metadata/migrate.ts`: `ALTER TABLE filevora_assets ADD COLUMN focus_json <text type>` inside the existing duplicate-column guard. Do not backfill a value. Existing rows stay null.

`pnpm build`, then `pnpm schema:check`, then write the printed sha into `packages/filevora/test/fixtures/schema-0.5.x.json` `currentSchemaSha256`.

Extend `packages/filevora/test/schema-upgrade.test.ts`: a database with an asset row, then `migrate`, has `focus_json` null and the other columns unchanged. A second migrate is a no-op. SQLite is required. Postgres and MySQL only if that file already runs them.

## Public fields

`packages/filevora/src/types/index.ts`

- `FileVersionInfo.crop?: SmartCropMetadata`
- `FileRecord.focus?: { x: number; y: number; source: ... }`
- `FileVariant` gains optional `crop` and optional `errorCode`

`loadVariants` in `service.ts` must also return failed rows (remove the `status = 'ready'` filter, or add `OR status = 'failed'`). Map `status` from the row instead of hardcoding `'ready'`. Parse `metadata_json.crop` into `crop`. Parse `cropError.code` into `errorCode`. `toAssetInfo` copies `crop` onto `FileVersionInfo` and maps a non-ready variant to `status: 'failed'` (already the case) plus `errorCode`.

Do not sign a URL for a failed version. Check the delivery and folder-contents version lists and skip status other than `ready`.

`FileRecord.focus`: if `focus_json` parses as a manual point, use it with `source: 'manual'`. Otherwise, if a ready smart variant has `crop.focus`, use that. Otherwise omit `focus`. Parsing failure omits `focus` and does not throw.

`mapFile` reads `focus_json`. A missing column (host has not migrated) reads as null the same way version metadata does, or the select uses a catalog check. Prefer a catalog check modeled on `version-columns.ts` so a 1.12 database still serves `get` before migrate. Writing a smart version still requires the version metadata column, which step 04 already enforces.

Export `SmartCropMetadata` from `filevora/server` if `FileRecord` is exported there.

## Doctor

`packages/filevora/src/diagnostics/doctor.ts`

- Check id `smart-crop`, `required: false`.
- Off: `status: 'pass'`, message says smart crop is off.
- On: message includes the ratio set, `minTrim`, and the detector list.
- On, and the chain contains `faces`: `status: 'warn'`, fix says a host detector is required because no face model ships in the package.
- On: count image files that are ready, not trashed, whose preset is `media-library` or `web-optimized` (or whichever presets are in the versions map), and that have no ready variant named `${counterpart}-smart` for a configured counterpart. Message tells the operator to run `filevora smart-crop backfill`. The command can be mentioned before step 07 adds it.

## Tests

- Config: invalid ratio set fails. `minTrim` 0.7 fails. `minTrim` 0 and 0.6 pass. Unknown detector fails. Default object matches the master plan table.
- `get` on a file with a smart version includes `versions['HD-smart'].crop` and `focus` when the test writes the row. A failed smart row appears with `status: 'failed'` and `errorCode`.
- Migration test described above.
- `SAMPLE_ENV_VALUES` typecheck stays exhaustive.

Do not add the HTTP focus route in this step. Do not commit.

## Done when

- `pnpm schema:check` passes.
- A new env key is present in `SAMPLE_ENV_VALUES` and in the generated config schema.
- With the flag false, doctor passes and a publish test from step 04 still shows no twin.
