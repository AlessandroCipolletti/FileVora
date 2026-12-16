---
name: "Filevora 1.13 Smart crop — Step 09: changelog"
overview: "Write the 1.13.0 notes under ## Unreleased. Do not bump the version and do not run pnpm release."
todos:
  - id: changelog
    content: "CHANGELOG.md Unreleased section for smart crop"
    status: completed
isProject: false
---

# Step 09 — Changelog

Master: `.cursor/plans/filevora-1.13-smart-crop.plan.md`.

Edit `CHANGELOG.md` only, plus a changelog test if one asserts the Unreleased section is non-empty or follows a heading shape. Do not bump `packages/filevora/package.json`. Do not edit `src/version.ts`. Do not run `pnpm release`.

`## Unreleased` already exists and is empty. Fill it. The release script renames that heading to `## 1.13.0 - <date>` later.

Match the voice of the 1.12.0 and 1.9.0 entries: what a host does, what stays the same when the flag is off, and the design links.

## Added

- Smart-crop versions, off by default (`FILEVORA_SMART_CROP_ENABLED`). `media-library` gains `HD-smart` and `SD-smart`. `web-optimized` gains `hd-smart` and `thumbnail-smart`. Same format and max size as the counterpart. Ratio sets `16:9` (default) and `4:3`. Link ADR 0044, `docs/smart-crop.md`, and `docs/agents/smart-crop.md`.
- `crop` on those versions and `focus` on the file. `PUT /files/:fileId/focus` and `files.setFocus`. Operation `file.focus`. Hosts that return `true` from `authorize` are unchanged. Allowlists must add `file.focus`.
- `filevora smart-crop backfill` and `reprocessFile({ smartCropOnly: true })`, including bulk reprocess.
- Detector chain, host `smartCrop.detector`, and optional description-box reuse (`FILEVORA_SMART_CROP_USE_DESCRIPTIONS`, no extra Gemini call).
- `pnpm bench:smart-crop`.
- Telemetry span `filevora.processing.smart_crop` and metrics `filevora.smart_crop.duration` and `filevora.smart_crop.count`.
- Migration: `filevora_assets.focus_json`. `filevora migrate` is required before focus can be stored. Existing rows stay null.

## Changed

- None for a host that leaves the flag off.

Mention `SMART_CROP_DISABLED`, `SMART_CROP_UNSUPPORTED`, and `FOCUS_INVALID` in the Added section in one sentence, not as a breaking change.

Do not commit. The parent agent commits this step.
