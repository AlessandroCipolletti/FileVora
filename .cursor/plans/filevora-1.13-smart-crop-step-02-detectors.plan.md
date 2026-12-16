---
name: "Filevora 1.13 Smart crop — Step 02: detectors"
overview: "FocusDetector chain with smartcrop as the default box detector, plus attention and entropy point detectors. Not wired into image publishing."
todos:
  - id: dep
    content: "Add smartcrop as a direct dependency, or vendor it if it is not dependency-free"
    status: completed
  - id: chain
    content: "analyzeImage plus smartcrop, attention, entropy, and the chain"
    status: completed
  - id: tests
    content: "Determinism, minScale box size, attention fixture, fallback on throw"
    status: completed
isProject: false
---

# Step 02 — Detectors

Master: `.cursor/plans/filevora-1.13-smart-crop.plan.md`. Step 01 landed `ratio.ts`, `box.ts`, `types.ts`, and ADR 0044.

Do not call these detectors from `publishImages` or `publishImagePreset`. Do not add environment variables. That is step 04 and step 05.

## Dependency

Add `smartcrop` to `packages/filevora/package.json` `dependencies` with pnpm. Read the installed package's `package.json` and confirm:

- license is MIT
- `dependencies` is missing or empty
- there is no native binding

If any check fails, remove the dependency and vendor the MIT source plus its license header under `packages/filevora/src/smart-crop/vendor/smartcrop.ts`. Record the choice in a short paragraph in ADR 0044. Do not add a second copy of the license file at the repo root.

If the package ships without types, add a local `smartcrop.d.ts` next to the adapter. Do not use `any` for the crop result. Type `topCrop` as `{ x, y, width, height, score? }`.

Sharp stays an optional dependency. The attention and entropy adapters import Sharp the same way `processors/sharp-shared.ts` does (`loadSharp`). A missing Sharp returns null from those detectors. It does not throw out of the chain.

## Code

`packages/filevora/src/smart-crop/analyze.ts`

- `analyzeImage(sharp, inputPath, maxPixels)` → `AnalysisImage`.
- Rotate first. Long side 512. `fit: 'inside'`. `withoutEnlargement: true`. RGBA via `ensureAlpha().raw()`.
- `sourceWidth` / `sourceHeight` are the oriented full-image dimensions, not the 512 preview.

`packages/filevora/src/smart-crop/detectors/smartcrop.ts`

- `createSmartcropDetector()`.
- Request width and height are the pixel box on the analysis image (`minScale: 1`).
- Map `topCrop` back to normalized source coordinates.
- If the returned size differs from the request by more than 2 analysis pixels, still return the center and the returned box so `box.ts` can keep its own size. Document that `run.ts` (step 04) is what enforces the size. This step's detector returns both.

`packages/filevora/src/smart-crop/detectors/attention.ts`

- Implement the contract in the master plan, including the synthetic-fixture fallback if `attentionX` / `attentionY` fail sharp#3675.
- Export the helper the test uses so the fixture does not need a file on disk: a generated RGB buffer is enough.

`packages/filevora/src/smart-crop/detectors/entropy.ts`

- Same point extraction with `sharp.strategy.entropy`.

`packages/filevora/src/smart-crop/detectors/chain.ts`

- `runFocusChain({ detectors, image, request })`.
- A throw or a null becomes the next detector.
- `attention` is appended when the name list does not include it.
- Order is otherwise preserved.
- `parseDetectorList(value: string)` accepts the known tokens from the master plan and throws `INVALID_CONFIG` (use `fail` from `errors/error.ts`) for an unknown token. `faces` and `descriptions` parse successfully. In this step, `faces` and `descriptions` resolvers return null. Step 06 replaces `descriptions`.

`packages/filevora/src/smart-crop/detectors/index.ts` re-exports the builders. No barrel import from client code.

## Tests

`packages/filevora/test/smart-crop-detectors.test.ts`

- Two calls to `smartcrop` on the same RGBA buffer and the same request return the same box.
- The request passed into the smartcrop function is the exact width and height, and the options object includes `minScale: 1`. Inject a fake `crop` function to prove this without depending on the library's search. Also run one real call on a generated buffer so the dependency is executed.
- A smartcrop function that throws falls through to attention (fake attention that returns a known point).
- Attention on a generated image: flat mid-gray, one white disk. Analysis long sides 128, 256, 512, and 1024. The reported point is within 15% of the diagonal of the disk center. If the shipped fallback is the one that passes, assert that path, not the raw `attentionX` values.
- `parseDetectorList('smartcrop,attention')` equals those two tokens. `parseDetectorList('nope')` throws `INVALID_CONFIG`. `parseDetectorList('entropy')` results in the chain `entropy` then `attention` when run through the append helper.
- `pnpm why smartcrop` (or the installed package.json) shows no transitive dependencies. Assert that in the test by reading `node_modules/smartcrop/package.json` when the dependency path was chosen. Skip that assertion when the ADR says the source is vendored, and assert the vendor file contains the MIT notice instead.

Do not import the detectors from `src/client`. Do not commit.

## Done when

- `smart-crop-detectors.test.ts` passes.
- `package.json` either depends on `smartcrop` or the ADR explains the vendor.
- Image publishing is unchanged.
