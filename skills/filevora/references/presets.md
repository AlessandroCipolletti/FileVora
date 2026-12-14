# Presets: which one to choose

Named presets expand to allowlisted transform operations. Pass `preset` on upload/import or set `FILEVORA_DEFAULT_PRESET` (`defaults.preset`).

## Built-in presets

| Preset | Publishes | Use when |
| --- | --- | --- |
| `web-optimized` (default) | `thumbnail`, `optimized`, `hd` | General web images and videos |
| `media-library` | Image: `HD` PNG (5000px), `STD` WebP (2500px), `SD` WebP (640px). Video: `HD`/`STD`/`SD` MP4 + `*_thumb` WebP + `AUDIO` M4A (+ `*_T` WebM and PNG thumbs when alpha). Audio: `HD` MP3 320k, `SD` MP3 128k | Full media library with a predictable HD/STD/SD ladder |
| `avatar`, `thumbnail`, `og-image`, `hero`, `social-square` | Single sized image derivative | Profile pictures, cards, social previews |
| `video-480p`, `video-720p`, `video-1080p`, `video-preview`, `poster`, `thumbnails`, `sprites` | Video transcodes, WebP posters/thumbnails, WebVTT + JSON sprite timelines | Video players and scrubbers (requires FFmpeg) |
| `video-hls` (experimental) | Version `hls`: an HLS VOD package (master + media playlists, fMP4 segments, ladder `360,480,720,1080` without upscaling) | Long videos and adaptive streaming. **Experimental** (excluded from 1.x semver stability); requires FFmpeg with the `hls` muxer, `libx264`, `aac`. Not added to `media-library` or `web-optimized`. See [docs/agents/hls.md](../../../docs/agents/hls.md) |
| `audio-mp3`, `audio-aac`, `audio-loudnorm`, `audio-waveform`, `audio-describe` | Transcoded audio, EBU R128 loudnorm, waveform PNG + peaks JSON, probe metadata | Audio pipelines (requires FFmpeg) |
| `pdf-pages`, `pdf-cover` | PNG page renders | PDF thumbnails and previews (requires Poppler `pdftoppm`) |

## Custom presets

Define custom recipes in `createFiles({ presets: { ... } })` or `FILEVORA_PRESETS` (JSON). Never pass raw FFmpeg flags; only catalog transform operations are accepted. `FILEVORA_THUMBNAIL_WIDTH` (`320` or `480`, default `480`) controls the `thumbnail` preset and legacy video poster width.
