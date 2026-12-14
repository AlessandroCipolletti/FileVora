# Transform an asset

`POST /files/:fileId/transform` queues one transform and returns immediately.

```json
{
  "launched": true,
  "jobId": "job_…",
  "fileId": "file_…",
  "sourceFileId": "file_…",
  "replace": false
}
```

`replace` defaults to `false`: a new `fileId` is created and the source asset is left in place. Pass `"replace": true` to keep the same `fileId`, overwrite the original file, and update the database row in place.

The config is one object. `operations` is a list of discriminated steps. Unknown keys are rejected.

```json
{
  "replace": false,
  "operations": [
    { "op": "image.crop", "x": 0, "y": 0, "width": 200, "height": 200 },
    { "op": "image.resize", "width": 320, "height": 320, "fit": "cover" }
  ]
}
```

```json
{
  "operations": [
    { "op": "video.crop", "x": 0, "y": 0, "width": 640, "height": 360 },
    { "op": "video.trim", "startMs": 1000, "endMs": 4000 },
    { "op": "video.resize", "width": 320, "height": 180 }
  ]
}
```

```json
{ "operations": [{ "op": "pdf.removePages", "pages": [2, 4] }] }
```

Valid operations depend on the sniffed original, not the filename:

- `image/*`: `image.resize`, `image.crop`
- `video/*`: `video.resize`, `video.crop`, `video.trim`, `video.poster`, `video.thumbnails`, `video.sprite`, `video.hls` (experimental)
- `application/pdf`: `pdf.removePages`, `pdf.pages`, `pdf.text`
- Office documents (Word, PowerPoint, Excel): `office.toPdf`
- `audio/*`: `audio.transcode`, `audio.loudnorm`, `audio.waveform`, `audio.describe`

`pdf.pages` renders selected pages, or every page when `pages` is omitted, with Poppler's `pdftoppm`. `format` is `png`, `jpeg`, or `webp`. `dpi` is 36–300. `width` and `height` bound the image. Presets `pdf-pages` and `pdf-cover` do the same. A missing `pdftoppm` is `PROCESSOR_UNAVAILABLE`. Install Poppler (`poppler-utils` on Debian and Ubuntu, `brew install poppler` on macOS). Text extraction does not need it. More than 50 pages requires an explicit `pages` list.

`video.poster`, `video.thumbnails`, and `video.sprite` publish versions on the same asset. They can be sent alone, or as the `poster`, `thumbnails`, and `sprites` presets. Mixing one of them with `video.resize`, `video.crop`, or `video.trim` is `TRANSFORM_REJECTED`. `video.poster` takes `atMs` or `atPercent`. `video.thumbnails` takes `count`, `intervalMs`, `atMs`, or `atPercent`. `video.sprite` takes `columns`, `rows`, and optional `cellWidth` and `intervalMs`, and also writes `{version}-vtt` (`text/vtt`) and `{version}-json`.

`video.hls` (**experimental**, [ADR 0036](../../adr/0036-hls-output.md), guide [docs/hls.md](../hls.md)) encodes an HLS VOD package stored as the version `hls` on the same file (no new `fileId`; the original and other versions stay). It **must be the only operation** of the transform; anything next to it is `TRANSFORM_REJECTED` ("video.hls must be the only operation."). Send stills in a separate transform, or use a custom preset that combines them. Every key is optional and unknown keys are rejected:

| Key | Values | Default |
| --- | --- | --- |
| `renditions` | 1–6 even integers, 144–2160 (short side in pixels; larger than the source or `FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT` are dropped) | `FILEVORA_HLS_RENDITIONS` (`360,480,720,1080`) |
| `segmentSeconds` | integer 2–10 | `FILEVORA_HLS_SEGMENT_SECONDS` (`6`) |
| `audio` | `shared` or `muxed` | `shared` |
| `segmentFormat` | `fmp4` or `ts` | `fmp4` |
| `bitrates` | object, key a 3–4 digit short side (`"720"`), value 100000–50000000 bps | `FILEVORA_HLS_BITRATES` over the built-in table |

```json
{ "operations": [{ "op": "video.hls", "renditions": [360, 720], "segmentSeconds": 4 }] }
```

Each `video.hls` transform runs as job type `hls` and always encodes a new package, which replaces the previous one atomically; old private HLS URLs then answer `DELIVERY_REVOKED`. The file's preset becomes `hls`, and a later `reprocessFile(id, { onlyFailed: false })` re-encodes with the same options. Read the URL with `files.getHlsUrl` or `versions.hls.url`; never sign `/content/:token` for `hls`.

The source asset is read from the metadata database. A missing row is `FILE_NOT_FOUND`.

A bad config is `TRANSFORM_REJECTED` before a job starts. `context.field` is the key, `context.reason` says why, `context.detectedType` is the sniffed type, and `context.validOperations` lists what that type accepts.

```ts
import { createFiles } from 'filevora/server';

const files = createFiles();
const job = await files.transform('file_…', {
  operations: [{ op: 'image.resize', width: 640 }],
}, { principal });
```

```ts
const client = createUploadClient({ endpoint: 'https://app.example/api/files' });
const job = await client.transform('file_…', {
  replace: false,
  operations: [{ op: 'pdf.removePages', pages: [1] }],
});
```

Progress for upload, URL download, and this transform is `GET /files/:fileId/progress`. The JSON and SSE body use the same fields: `fileId`, `fileId`, `jobId`, `phase` (`upload`, `download`, or `processing`), `state`, `percentage`, `etaMs`, `quiet`, `terminal`, optional `errorCode`, and `description` when the asset asked for a description (`{ status, terminal, errorCode? }`, see `docs/agents/descriptions.md`). The terminal success event adds `versions`, including `_original.url`. For an asset with a pending description the SSE stream stays open until `description.terminal`.

Image resize and crop use Sharp. Video uses FFmpeg. PDF page removal uses pdf-lib. The job runs on the BullMQ queue.
