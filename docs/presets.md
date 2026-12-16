# Presets

A preset is a name for a transform. Upload, URL import, and `POST /files/:fileId/transform` accept that name instead of raw width and height. Versions show up on `GET /files/:fileId/versions` and on the progress event, with the same signed URLs as any other version.

`media-library` is the Boostrad ladder. Set `FILEVORA_DEFAULT_PRESET=media-library` when a host wants those version names. Images: `HD` PNG (max long edge 5000, compression 9), `STD` and `SD` WebP (2500 and 640, quality 90). Video: `HD`/`STD`/`SD` H.264 MP4 at CRF 23 and AAC 128 kbps (max long edge 3840/1920/640, no enlargement, even dimensions). Frame thumbs are WebP at qualities 88, 80, and 65. PNG thumbs and `HD_T`/`STD_T`/`SD_T` VP9 WebM are written when the source has alpha. `AUDIO` is an AAC M4A extracted only when the video has an audio stream. Audio files: `HD` MP3 at 320 kbps and `SD` MP3 at 128 kbps. HEIC/HEIF is converted to PNG before the image ladder. A container with no picture (audio-only WebM) is encoded as audio.

`web-optimized` remains the default (`FILEVORA_DEFAULT_PRESET`). It is the existing image and video pipeline: WebP thumbnail, optimized, and HD for images, a poster plus H.264 renditions for video, and AAC for audio. The thumbnail width and the legacy video poster width are `FILEVORA_THUMBNAIL_WIDTH` or `defaults.thumbnailWidth`: `320` or `480`, default `480`. Any other value is `INVALID_CONFIG`. Optimized 1280, HD 1920, and video 720/1080 stay fixed.

When `FILEVORA_SMART_CROP_ENABLED=true`, those image counterparts get twins. `media-library` writes `HD-smart` (PNG, long side 5000) and `SD-smart` (WebP, long side 640). `web-optimized` writes `hd-smart` (WebP, width 1920) and `thumbnail-smart` (WebP, width `FILEVORA_THUMBNAIL_WIDTH`). Web-optimized resizes by width. Media-library fits the long side. `STD` and `optimized` do not get twins unless `FILEVORA_SMART_CROP_VERSIONS` lists them. The flag defaults to false, so the counterparts stay as they are until the host opts in. Guide: [docs/smart-crop.md](smart-crop.md).

When `placeholders.enabled` is true (default), every preset run computes `placeholder` metadata first so list and progress responses can show a blur or dominant color before variants finish. See [placeholders.md](placeholders.md).

## Built-in presets

Image versions are WebP. `contain` does not enlarge the source. `cover` crops to the exact box and may upscale. Video renditions are H.264 MP4 with AAC and may upscale to the named height. The original file stays in place when the preset runs at upload time.

| Preset | Media | Versions | What it produces |
| --- | --- | --- | --- |
| `web-optimized` | image, video, audio | `thumbnail`, `optimized`, `hd` (audio: `optimized` only) | Image WebP at `FILEVORA_THUMBNAIL_WIDTH` (default 480), 1280, and 1920 wide, without enlargement. Video poster uses the same thumbnail width, plus 720p, and 1080p when the source is taller than 720. Audio AAC in an M4A file. |
| `thumbnail` | image | `thumbnail` | WebP, `FILEVORA_THUMBNAIL_WIDTH` wide (default 480), contain. |
| `avatar` | image | `avatar` | WebP, 512×512, cover. |
| `og-image` | image | `og` | WebP, 1200×630, cover. |
| `hero` | image | `hero` | WebP, 1920 wide, contain. |
| `social-square` | image | `square` | WebP, 1080×1080, cover. |
| `video-480p` | video | `480p` | MP4 scaled to 480px tall. |
| `video-720p` | video | `720p` | MP4 scaled to 720px tall. |
| `video-1080p` | video | `1080p` | MP4 scaled to 1080px tall. |
| `video-preview` | video | `preview` | First 5 seconds, scaled to 480px tall. A shorter source is not padded. |
| `poster` | video | `poster` | One WebP frame from the start, at most 1280 wide. A custom preset can set `atMs` or `atPercent`. |
| `thumbnails` | video | `thumb-1` … `thumb-4` | Four WebP frames spread across the duration, 160 wide. |
| `sprites` | video | `sprite`, `sprite-vtt`, `sprite-json` | A 4×2 WebP contact sheet, a WebVTT cue file, and a JSON timeline. |
| `video-hls` (experimental) | video | `hls` | Adaptive HLS VOD package: H.264 renditions 360/480/720/1080 by short side (never upscaled), shared AAC audio, fMP4 segments, master playlist. Job type `hls`. See [docs/hls.md](hls.md). |
| `pdf-pages` | pdf | `page-1` … | One PNG per page, 72 DPI, at most 640 wide. Needs `pdftoppm` from Poppler. |
| `pdf-cover` | pdf | `page-1` | Page 1 as WebP, at most 800 wide. |
| `pdf-text` | pdf | `text` | JSON with document metadata and the text of each page. |
| `office-pdf` | office | `pdf` | LibreOffice conversion of a Word, PowerPoint, or Excel file. Optional. |
| `audio-mp3` | audio | `mp3` | MP3 at 128 kbps. |
| `audio-aac` | audio | `aac` | AAC in an M4A file at 128 kbps. |
| `audio-loudnorm` | audio | `normalized` | EBU R128 loudness normalization to AAC. |
| `audio-waveform` | audio | `waveform`, `waveform-json` | A PNG waveform and a JSON peak map. |
| `audio-describe` | audio | `describe` | JSON duration, codec, sample rate, channels, and bitrate. |

`video-1080p` fails when `FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT` is below 1080.

## Upload and URL import

```ts
await files.createUpload(
  { filename: 'face.png', mimeType: 'image/png', bytes, preset: 'avatar' },
  ctx,
);
```

```json
{ "url": "https://cdn.example/photo.jpg", "preset": "og-image" }
```

The preset is stored on the asset and expanded when the original is verified. An unknown name fails the session. A name that does not match the sniffed type fails completion with `TRANSFORM_REJECTED`. `context.validPresets` lists the names for that type.

## Transform

```json
{ "preset": "thumbnail" }
```

A single-output preset becomes its operations and follows `replace` (default `false`; pass `replace: true` to overwrite in place). Extra operations run after the preset:

```json
{
  "preset": "avatar",
  "operations": [{ "op": "image.resize", "width": 128, "height": 128, "fit": "cover" }]
}
```

`web-optimized`, `poster`, `thumbnails`, and `sprites` add versions on the same asset instead of replacing the original. Passing `operations` together with those presets is rejected. Use a single-output preset, or send `operations` alone.

Frame operations sent without a preset also add versions:

```json
{
  "operations": [
    { "op": "video.poster", "atPercent": 25, "width": 640 },
    { "op": "video.thumbnails", "count": 6, "width": 320 },
    { "op": "video.sprite", "columns": 5, "rows": 5, "cellWidth": 160 }
  ]
}
```

`sprite.vtt` cues look like `sprite.webp#xywh=0,0,160,90`. `sprite.json` repeats that geometry. The sheet and the map are separate versions, delivered with the same signed or public URL as any other version.

## Custom presets

In config:

```ts
createFiles({
  presets: {
    badge: {
      family: 'image',
      version: 'badge',
      operations: [{ op: 'image.resize', width: 64, height: 64, fit: 'cover' }],
    },
  },
});
```

Or `FILEVORA_PRESETS` as the same JSON object. Explicit `presets` in code wins over the environment variable. Names must be lowercase and must not reuse a built-in name. Each operation must match `family` (`image`, `video`, or `pdf`) and the transform schema (`image.resize`, `image.crop`, `video.resize`, `video.crop`, `video.trim`, `video.poster`, `video.thumbnails`, `video.sprite`, `pdf.removePages`, `pdf.pages`). `video.resize` may omit `width`; height is scaled and the width stays even. Poster, thumbnail, and sprite operations are stored as versions and cannot be mixed with a resize, crop, or trim in the same custom preset.

### Custom HLS presets (experimental)

A custom preset may hold **one** `video.hls` operation ([options](hls.md#with-custom-options-the-videohls-transform-operation)), alone or together with `video.poster`, `video.thumbnails`, and `video.sprite`. It cannot be combined with `video.resize`, `video.crop`, or `video.trim`, and `version` must be absent or `hls`; anything else is `INVALID_CONFIG`. The package is always version `hls`. Stills are named like the built-in presets (`poster`, `thumb`, `sprite`, repeats `-2`, …) and run before the encode:

```ts
createFiles({
  presets: {
    'stream-kit': {
      family: 'video',
      operations: [
        { op: 'video.hls', renditions: [360, 720] },
        { op: 'video.poster', atPercent: 10, width: 640 },
        { op: 'video.sprite', columns: 5, rows: 5, cellWidth: 160 },
      ],
    },
  },
});
// versions: poster, sprite, sprite-vtt, sprite-json, hls
```

A preset whose only operation is `video.hls` runs as job type `hls`; a combined one runs as a `preset` job. `listPresets()` marks HLS presets `experimental: true`. HLS is experimental ([ADR 0036](../adr/0036-hls-output.md)).

`filevora doctor` reports the default preset, the thumbnail width, and any custom names. `filevora init` writes `FILEVORA_DEFAULT_PRESET=web-optimized` and `FILEVORA_THUMBNAIL_WIDTH=480` into the env template.

`listPresets()` from `filevora/server` returns the built-in and custom summaries.
