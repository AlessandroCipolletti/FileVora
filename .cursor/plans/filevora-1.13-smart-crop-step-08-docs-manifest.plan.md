---
name: "Filevora 1.13 Smart crop — Step 08: docs and manifest"
overview: "Agent-facing docs, skill row, capability manifest, recipe, and benchmark numbers from a real run. Default chain stays smartcrop,attention."
todos:
  - id: bench-docs
    content: "Run the benchmark and write docs/benchmarks/smart-crop.md plus the ADR results"
    status: completed
  - id: docs
    content: "docs/smart-crop.md, agent page, skill, README, llms, presets, licenses"
    status: completed
  - id: manifest
    content: "capabilities.hand.json, integration capability, foundations allowlist, pnpm manifest"
    status: completed
  - id: recipe
    content: "smart-crop-e2e recipe for both ratio sets"
    status: completed
isProject: false
---

# Step 08 — Docs, manifest, skill, benchmark results

Master: `.cursor/plans/filevora-1.13-smart-crop.plan.md`, sections Docs and manifest, and Benchmark.

The feature behavior is already implemented. This step makes it usable by an agent and records measured numbers. Do not change the default detector chain.

## Benchmark write-up

Run `pnpm bench:smart-crop` on the committed set for both ratio sets. Copy the real hit rate, retention, mean focus distance, and mean milliseconds into:

- `docs/benchmarks/smart-crop.md`
- the `## Benchmark` section of `adr/0044-smart-crop.md`, replacing the placeholder sentence

If `attention` beats `smartcrop` by more than 5 hit-rate points, keep `smartcrop,attention` as the default and say so in bold at the top of the benchmark doc.

Run the point-detector path with `bias: 'none'` and, if `box.ts` can do it without a behavior change for the default, a thirds bias. Enable the bias only when the master plan's rule says it wins (more than 2 hit-rate points, and no tag drops by more than 2). Otherwise record that centering stays.

If the small-subject / portrait-on-wide hit rate is poor, you may lower `minTrim` when confidence is low. Document the threshold in the ADR. If you do not have a clear improvement, leave `minTrim` alone and say so.

Also record, from the same run or a single fixture timing in the benchmark output: analysis milliseconds and the byte size of the two extra versions versus HD+SD, as the storage note in `docs/smart-crop.md`. Do not invent either number.

## Docs

`docs/smart-crop.md` for humans and `docs/agents/smart-crop.md` for agents. The agent page is short: when to enable, the env vars, the version names, `setFocus`, backfill, and the two stop conditions.

Include:

- Both ratio sets and the table from `commonSmartRatioTable` for the common camera ratios. A test reads the markdown table and compares it to the function, so they cannot drift.
- Tie rule, with 4:3 → 16:9 and 3:4 → 9:16.
- `minTrim` zoom when the source already matches.
- Formats and max sizes, including the web-optimized width resize versus the media-library long side.
- Detectors, the deferred face model, host `smartCrop.detector`, and description reuse.
- Manual focus and an `object-position` example that uses `focus.x` and `focus.y` as percentages.
- Storage cost from the measured fixtures.
- Backfill and `smartCropOnly`.
- How to run `pnpm bench:smart-crop --dir`.
- Limitations: images only, first frame of an animation, no perfect detection, feature off by default.

Also update:

- README feature list
- `llms.txt` and `llms-full.txt`
- `docs/presets.md` (the twins)
- `docs/descriptions.md` (subject box, same request, off by default)
- `docs/licenses.md` (`smartcrop` MIT, or the vendored notice)
- `skills/filevora/SKILL.md` need → feature row and `skills/filevora/references/stop-conditions.md`
- Reference pages that `pnpm manifest` regenerates. Edit the generator, then run `pnpm manifest`. Do not hand-edit `docs/agents/capabilities.json` or `packages/filevora/capabilities.json`.

`docs/agents/capabilities.hand.json`: feature `smartCrop` set to `tested`, plus a paragraph that names the tests `packages/filevora/test/smart-crop-*.test.ts`, ADR 0044, and `docs/agents/smart-crop.md`.

`packages/filevora/test/foundations.test.ts`: add `smartCrop` to `testedNow`.

`filevora.integration.json`: add capability `smart_crop` and the recipe. `CAPABILITY_FEATURES` in `packages/filevora/test/feature-docs.test.ts` maps `smart_crop` to `['smartCrop']`. Run `pnpm build` so `packages/filevora/filevora.integration.json` matches.

## Recipe

`docs/recipes/smart-crop-e2e/run.ts`, registered in `scripts/recipes.ts`.

Enable smart crop. Upload three generated images: 4:3, 3:4, and 16:9. Run once per ratio set (two processes, or one process that reconfigures if the SDK allows). Print the chosen ratio and the normalized crop box for `HD-smart` or `hd-smart`. Finish with the JSON success line the other recipes use (`ok`, `recipe`).

The recipe needs Redis and S3 the same way `placeholders-e2e` does. Do not skip it.

## Doc honesty

Run the existing doc tests that fail when an env var, route, CLI command, error code, or capability is missing (`config-surface`, `feature-docs`, `foundations`, routes, CLI help). Fix the gaps they report. Add `SMART_CROP_DISABLED`, `SMART_CROP_UNSUPPORTED`, and `FOCUS_INVALID` anywhere the error catalog is enumerated, if step 07 did not already satisfy the generator.

Do not commit. Do not bump the package version.

## Done when

- `pnpm manifest:check` passes, or `pnpm manifest` has been run and the generated files match.
- The ratio table test against `docs/smart-crop.md` passes.
- The benchmark doc contains numbers from the run, and the default chain is still `smartcrop,attention`.
- `docs/agents/smart-crop.md` is enough for an agent to enable the feature without reading the ADR.
