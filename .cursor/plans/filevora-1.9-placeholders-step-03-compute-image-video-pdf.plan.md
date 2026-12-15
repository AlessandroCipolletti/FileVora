# Step 03 — Compute from image, video, PDF (1.9.0)

## `computePlaceholder(input): Promise<Placeholder | null>`

Respect `config.placeholders.enabled` and `formats`; never throw to caller (log/telemetry later).

| Kind | Source |
| --- | --- |
| Image | Sharp pipeline: `rotate()`, max 100×100 shrink-on-load, `limitInputPixels`; HEIC via existing path; animated → frame 0 |
| Video | Same frame as poster (`frames.ts` selection); honor display SAR/rotation; no extra stored variant if poster missing — extract small buffer only |
| PDF | If `placeholders.pdf === 'existing'` and page-1 PNG exists from normalize → use it; `render` uses pdftoppm; `off` skip |
| Audio/text/office | return null |

## Worker integration

- New internal step invoked **before** heavy preset work in `worker/run.ts` / `media-library.ts` / `publishImagePreset` entry.
- Optional dedicated BullMQ job type `placeholder` only if queue priority needed; else first sub-step of `preset` job.
- Persist via step 02 store; link content on verified upload.

## Tests

- `placeholders-image.test.ts`, `placeholders-video.test.ts`, `placeholders-pdf.test.ts`: EXIF 6 → portrait dims; video matches poster frame; PDF modes; audio null.

## Done when

- Integration tests show placeholder on disk after image/video job (worker + redis).