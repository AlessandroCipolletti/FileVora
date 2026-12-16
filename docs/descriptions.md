# Asset descriptions

Filevora can describe an image, video, audio file, or PDF with Google Gemini and store the result on the asset row. Nothing is sent to Google unless a description actually runs.

## When a description runs

`describe` on an upload, URL import, or direct S3 registration overrides `FILEVORA_DESCRIBE_FILES` for that asset.

- `describe: true` runs a description when a Gemini key and a database are configured.
- `describe: false` does not, even if the default is on.
- Omit `describe` and the default `FILEVORA_DESCRIBE_FILES` applies. The default is `false`.

The work is a BullMQ job. Creating the asset does not wait for Gemini and a failed description does not fail the asset. `description_status` is `pending`, `done`, or `failed`. `description_error` explains a failure. `described_at` and `description_model` record the success.

`setDescriptionAdmit` from `filevora/server` is the host gate. The worker calls it after a source copy exists and before Gemini. `{ accept: false }` skips the request. `{ accept: true, release }` means the host accepted it; `release` runs only when the description does not finish. Install it in the worker process. It is not read from the environment, and a webhook after the run is not a substitute.

Every processing path starts the description when it finishes: the default and custom presets (with or without an `optimized` version), documents that need no processing, URL import, PDF merge and split, a transform that replaces the original, and a recipe. Starting it is idempotent. It does nothing when the description is already `done` or `failed`, and it does not queue a second job while one is queued or running. A description that fails never changes the processing state of the asset. An asset the safety scan rejects is never sent to Gemini.

## Progress and webhooks

An asset that asked for a description gets an optional `description` object in the progress snapshot (`GET /files/:fileId/progress`, JSON and SSE) and in every webhook body:

```json
{ "state": "ready", "terminal": true, "description": { "status": "pending", "terminal": false } }
```

- `status` is `pending` (queued or running), `done`, or `failed`.
- `terminal` is true when the status is `done` or `failed`, or when processing ended as `failed`, `quarantined`, or `deleted` and no description can start.
- `errorCode` is `DESCRIPTION_FAILED` when the status is `failed`. It is a constant. `description.error` stores the catalog message, never the provider reply. See [DESCRIPTION_FAILED](errors/DESCRIPTION_FAILED.md).
- `state` and `terminal` keep describing processing only. An asset without a description has no `description` field.

The SSE stream stays open after processing is terminal until `description.terminal` is true, then closes. Assets without a description close at the processing terminal event as before. `watchProgress` closes after `descriptionTimeoutMs` (default 600000) if a description never starts. Webhooks `description.completed` and `description.failed` are sent once when the description finishes. They can arrive before `processing.completed`, because the description starts as soon as the optimized copy exists. Read the `description` field, not the event order.

Assets created before this behaviour that are still `pending` stay `pending` until a description is requested again with `POST /files/:fileId/describe`.

`POST /files/:fileId/describe` runs it again for an asset that already exists. When a description finishes, its text is also embedded for [semantic search](search.md), together with a rendition of the file (a JPEG for images, for example) where Google's embedding model accepts one. This sends the rendition to Google a second time.  A failed embedding does not fail the description.

## Stored mode only

Descriptions and tags live in the host database (`description_long`, `description_short`, and `filevora_asset_tags`) so list and tag queries stay fast. A Gemini key is required before a description runs. Without it, `describe: true` returns `DESCRIPTION_NOT_CONFIGURED`.

```bash
FILEVORA_DATABASE_URL=postgres://user:password@127.0.0.1:5432/app
FILEVORA_DATABASE_URL=mysql://user:password@127.0.0.1:3306/app
FILEVORA_DATABASE_URL=sqlite://./filevora.sqlite
npx filevora migrate
```

Set `FILEVORA_GEMINI_API_KEY` as well. Without that key, `describe: true` returns `DESCRIPTION_NOT_CONFIGURED`.

## What Gemini receives

The job starts when a smaller copy exists and keeps going beside later encodes:

- Images: the web-optimized 1280px WebP.
- Video: the existing optimized H.264 file. `FILEVORA_DESCRIBE_VIDEO_HEIGHT` defaults to 720. Another height makes a separate proxy.
- Audio: a compressed mono AAC copy. Speech descriptions summarise what is said. Music and effects describe the sound.
- PDFs and text: the original. Inputs over 15 MiB use the Gemini Files API and the uploaded file is deleted afterwards.

`FILEVORA_GEMINI_MODEL` defaults to `gemini-3.5-flash-lite`. `gemini-2.5-flash` still accepts calls until 1 December 2026, then Google routes it to Gemini 3.5 Flash-Lite. The response is JSON with `description_long` (3000 characters), `description_short` (300 characters), and tags. Tags are lowercase, deduplicated, and limited to 12. A new description replaces previous Gemini tags and leaves tags whose origin is `manual`.

When smart crop is on and `FILEVORA_SMART_CROP_USE_DESCRIPTIONS=true` (`smartCrop.useDescriptions`, default `false`), that same response may also include a subject box `{ x, y, width, height }` normalized to the image, origin top-left. Filevora does not send a second Gemini request for the crop. Descriptions must already be enabled. If the image job runs before the box is stored, the local detector chain is used. A description that arrives later does not re-crop. `reprocessFile({ smartCropOnly: true })` applies a late box. Leave the flag off unless the user agrees. See [docs/smart-crop.md](smart-crop.md#descriptions).

Image and video tag categories are `subject`, `action`, `style`, `purpose`, and `emotion`. Audio categories are `kind` (`music`, `sound-effects`, `speech`) and `language`. PDF and text categories are `subject`, `purpose`, and `language`.

`GET /files/:id` includes `description` when one was requested. `GET /files?tag=landscape` filters stored assets by tag without a Gemini key. `q`, `descriptionStatus`, and `hasDescription` still need `FILEVORA_GEMINI_API_KEY`. See [list filters](list.md).

Content is sent to Google only for that job. The API key is not logged.
