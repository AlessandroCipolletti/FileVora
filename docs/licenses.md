# Licenses

The published package `filevora` is MIT. Copyright 2026 Alessandro Cipolletti. See `LICENSE`.

Runtime dependencies in the package:

- `zod` and `exceljs` are installed with the package.
- `sharp`, `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, and `pg` are optional dependencies that production installs need for images, S3, and Postgres. Image variants need `sharp`. Networked Postgres tests need `pg`.

Programs this package does not ship:

- FFmpeg and ffprobe come from the host. Video encoding uses libx264 and AAC; WebP posters use FFmpeg `libwebp` when available and fall back to Sharp otherwise.
- PDF page images use Poppler's `pdftoppm` from the host (`pdf.pages`, `pdf-pages`, `pdf-cover`, and the normalize preview). Text extraction does not require it.

No SBOM file is generated in this repository. `npm pack --dry-run` is the release contents check, and the resulting tarball is deleted.

## Placeholder encoders (in-repo ports)

ThumbHash encoding in `packages/filevora/src/placeholders/thumbhash.ts` is ported from [Evan Wallace ThumbHash](https://github.com/evanw/thumbhash) (MIT).

BlurHash encoding in `packages/filevora/src/placeholders/blurhash.ts` is ported from [Wolt BlurHash TypeScript](https://github.com/woltapp/blurhash/tree/master/TypeScript) (MIT).

ThumbHash and BlurHash **decoding** for `filevora/client/placeholders` lives in `packages/filevora/src/client/placeholders/` (same MIT sources). Minimal PNG data URLs follow the ThumbHash reference `rgbaToDataURL`.

The `thumbhash` and `blurhash` npm packages are devDependencies only; tests decode with them to verify the ports. They are not required at runtime.

## smartcrop

`smartcrop` 2.0.5 is a direct dependency ([Jonas Wagner, smartcrop.js](https://github.com/jwagner/smartcrop.js), MIT). It has no runtime dependencies and no native binding. The adapter in `packages/filevora/src/smart-crop/detectors/smartcrop.ts` passes analysis RGBA into `crop` and does not use a canvas. Smart crop itself stays off until `FILEVORA_SMART_CROP_ENABLED=true`. See [docs/smart-crop.md](smart-crop.md).
