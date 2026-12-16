---
name: "Filevora 1.13 Smart crop — Step 06: host detector and descriptions"
overview: "A host FocusDetector on createFiles, description-box reuse without an extra Gemini call, and an ADR note that faces stay deferred."
todos:
  - id: host
    content: "smartCrop.detector function runs first in the chain"
    status: completed
  - id: descriptions
    content: "Parse a subject box from the existing description response when the flag is on"
    status: completed
  - id: faces
    content: "Keep faces as a null detector and document the deferral"
    status: completed
isProject: false
---

# Step 06 — Host detector and description reuse

Master: `.cursor/plans/filevora-1.13-smart-crop.plan.md`, sections Detectors and Description reuse.

## Host detector

`createFiles` options `smartCrop.detector` may be a function with the `FocusDetector` signature. Keep the string form from step 05 working.

`resolveConfig` must not drop the function. If the Zod object cannot hold a function without breaking `scripts/build-schemas.ts` or the env parser, store the function on a side field that `resolveConfig` copies onto `ResolvedConfig` and that the JSON schema generator ignores. The env var never carries a function.

When the function is set, `runFocusChain` calls it first with source `host`. A null or a throw continues into the configured chain. Attention still ends the chain when it was not listed.

Doctor: if the chain contains `faces` and no function is registered, the step 05 warning stays. If a function is registered, that warning is not required for `faces` (the host may be the face detector). Keep the warning when `faces` is listed and the function is absent.

## Description reuse

Find the Gemini description prompt and the response parser (graphify query `asset description gemini prompt`).

When `smartCrop.useDescriptions` is true and descriptions are enabled:

- Add a subject box to the existing prompt instructions. Same request, same model call. The model may return `{ x, y, width, height }` normalized. Invalid or missing box means the local chain runs.
- Do not add a second Gemini call anywhere in `smart-crop/`.
- If the description row has no box at the moment the image job crops, use the local chain. Do not subscribe to description completion. Do not enqueue another crop. The ADR and, later, the docs say the host runs `reprocessFile({ smartCropOnly: true })` after the description exists. `smartCropOnly` arrives in step 07. This step only reads a box that is already stored.

When the flag is false, the prompt text is unchanged and the parser ignores a box if one appears.

Store a successful description box as detector source `descriptions` on `crop.focus`.

## Faces

Do not add `onnxruntime-node`. Do not vendor a model. `faces` stays a token that returns null. Add one sentence to ADR 0044 under the detector section: built-in faces are deferred because a model would be downloaded or vendored, and a host can pass `smartCrop.detector` instead.

## Tests

`packages/filevora/test/smart-crop-detectors.test.ts` or `smart-crop-descriptions.test.ts`

- A host function that returns a point is the recorded source, and the smartcrop adapter is not called.
- A host function that throws falls through to the next detector.
- With both flags on and a stored box, the crop focus source is `descriptions` and the Gemini client mock's call count is unchanged from a description-only run (zero extra).
- With `useDescriptions` false, a stored box is ignored and the local detector runs.
- With `useDescriptions` true and no stored box, the local detector runs and Gemini is not called by the crop path.

Do not commit.

## Done when

- The four tests pass.
- No new dependency was added.
- The description prompt is byte-identical when the flag is false (assert the built prompt string against the previous template, or snapshot the flag-off prompt in the test).
