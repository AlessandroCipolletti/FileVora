# Step 06 — Client & React (1.9.0)

## `filevora/client`

- `placeholderToDataURL(placeholder, { format?, width? })` — pure JS decode + minimal PNG data URL (no Node builtins).
- `placeholderStyle(placeholder)` → `{ backgroundColor, aspectRatio }`.
- Separate entry or dynamic import so upload client bundle does not include decoders (`foundations.test.ts` esbuild check).

## `filevora/react`

- `usePlaceholder(placeholder)` → `{ src, backgroundColor, aspectRatio, textColor }` memoized; no UI.

## Docs snippet

- Fade-in `<img>` example in `docs/placeholders.md`.

## Tests

- `placeholders-client.test.ts`: data URL decodes to expected size; style aspect ratio; bundle excludes decoders from main client import path.

## Done when

- CI browser bundle tests pass.