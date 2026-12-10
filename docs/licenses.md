# Licenses

The published package `filevora` is MIT. Copyright 2026 Alessandro Cipolletti. See `LICENSE`.

Runtime dependencies in the package:

- `zod` and `exceljs` are installed with the package.
- `sharp`, `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, and `pg` are optional dependencies that production installs need for images, S3, and Postgres. Image variants need `sharp`. Networked Postgres tests need `pg`.

Programs this package does not ship:

- FFmpeg and ffprobe come from the host. Video encoding uses libx264 and AAC; WebP posters use FFmpeg `libwebp` when available and fall back to Sharp otherwise.
- PDF page images use Poppler's `pdftoppm` from the host (`pdf.pages`, `pdf-pages`, `pdf-cover`, and the normalize preview). Text extraction does not require it.

No SBOM file is generated in this repository. `npm pack --dry-run` is the release contents check, and the resulting tarball is deleted.
