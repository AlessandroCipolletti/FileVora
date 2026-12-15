# Step 04 — Timing, progress, inline (1.9.0)

## Progress channel

- Extend `ProgressEvent` / SSE payload with optional `placeholder` once computed (additive).
- Emit mid-processing before terminal state; include in terminal snapshot when present.
- ADR 0017 channel unchanged; field additive only.

## Inline at upload

- After sniff/verify on **images** under `placeholders.inlineMaxBytes` (default measure → likely 5MB or 0=worker-only): run `computePlaceholder` synchronously in `completeUpload` path; measure latency in test comment for ADR.
- Skip when disabled, over limit, or Sharp missing.

## Failure handling

- Catch encoder/storage errors; file processing continues; `placeholder: null`.
- Per-step timeout for huge images (shrink-on-load).

## Tests

- Fake slow encoder after placeholder: progress receives placeholder before `ready`.
- Small PNG: `completeUpload` returns placeholder when inline enabled.
- Corrupt image: processing succeeds, placeholder null.

## Done when

- `placeholders-api.test.ts` (timing section) or dedicated `placeholders-progress.test.ts` green.