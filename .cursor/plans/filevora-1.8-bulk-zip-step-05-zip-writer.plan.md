---
name: "Filevora 1.8 Bulk/ZIP — Step 05: Streaming ZIP writer"
overview: "In-repo ZIP encoder: STORE, Zip64, data descriptors, UTF-8 names, streaming CRC-32; unit and fuzz tests."
todos:
  - id: writer
    content: "archive/zip-writer.ts — pipe entry streams, compute total length upfront"
    status: pending
  - id: zip64
    content: "Zip64 EOCD when size/count thresholds exceeded"
    status: pending
  - id: tests-format
    content: "archive-zip-format.test.ts — unzip -t, Python zipfile, length equality"
    status: pending
  - id: tests-slip
    content: "Naming fuzz — zip-slip, reserved Windows names, uniquify"
    status: pending
isProject: true
---

# Step 05 — Streaming ZIP writer

No S3 yet — tests use `Readable` from buffers.

## API sketch

`createZipStream(entries: { name: string, size: number, source: () => Readable, modifiedAt?: Date }[]): { stream, contentLength, abort }`

- STORE only in 1.8.0 (`compress: 'text'` deferred unless trivial).
- Data descriptors for CRC/size when streaming.
- `computeContentLength(entries)` including central directory + Zip64.

## Naming helpers

`archive/naming.ts` — sanitize, `original` | `id`, folders `none|kind|date`, dedupe names.

## Tests

- Round-trip small archive.
- Synthetic Zip64 total size (sparse length math without 4GiB data).
- 65536+ tiny entries (metadata only if too slow — cap with generator).
- Fuzz sanitize function.

## Done when

Writer validated by real unzip tools in CI (document Python fallback if `unzip` missing).