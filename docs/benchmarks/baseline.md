# Measured baseline

Historical measurement from 22 November 2026. It is not a supported-runtime claim. The operation is `test/hardening.test.ts`: one 1×1 PNG fixture turned into three WebP variants, including the in-process worker claim.

- Isolated run: `benchmark_image_ms=46`
- Full-suite run immediately after: `benchmark_image_ms=81`

23 November 2026, the same 1×1 PNG fixture, after the PDF preview and poster-encoder tests were added:

- Full suite: `benchmark_image_ms=88`
- A later full suite: `benchmark_image_ms=107`

23 November 2026, after the JavaScript emit moved to Vite library mode, one full suite printed `benchmark_image_ms=156` for the same 1×1 PNG fixture.

This is not a throughput, memory, or multi-size benchmark.
