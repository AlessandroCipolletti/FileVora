# Descriptions and privacy

AI asset descriptions and semantic search (experimental) are optional and off by default. Nothing is sent to Google unless a description actually runs.

## Opt-in and privacy

- Set `FILEVORA_GEMINI_API_KEY` to enable Gemini calls.
- `FILEVORA_DESCRIBE_ASSETS` defaults to `false`. Override per asset with `describe: true` or `describe: false` on upload/import, or trigger later via `POST /files/:fileId/describe`.
- Without `FILEVORA_GEMINI_API_KEY`, requesting `describe: true` or calling `q`, `descriptionStatus`, or `hasDescription` list filters returns `DESCRIPTION_NOT_CONFIGURED`. Do not retry unchanged.
- Always confirm with the user before enabling Gemini on an app that handles private or sensitive user uploads.
- Assets rejected by malware scanning are never sent to Gemini.

## What is sent to Google

- Images: the 1280px WebP derivative.
- Video: the optimized H.264 copy (`FILEVORA_DESCRIBE_VIDEO_HEIGHT`, default 720).
- Audio: a compressed mono AAC copy.
- PDFs and text: the original (inputs over 15 MiB use the Gemini Files API and are deleted afterwards).
- Default model: `FILEVORA_GEMINI_MODEL` (`gemini-3.5-flash-lite`).

## Tags and semantic search (experimental)

- A Gemini description replaces only `gemini`-origin tags and preserves `manual` tags. Tag filters (`tags`, `tagsAll`, `tagCategory`) do not require a Gemini key.
- When a description finishes, Filevora embeds the description and a file rendition with `gemini-embedding-2` (768 dimensions) into `filevora_asset_embeddings` in the host database for `POST /files/semantic-search` (experimental; excluded from the 1.0 semver stability promise).
