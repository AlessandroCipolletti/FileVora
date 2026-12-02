# DESCRIPTION_FAILED

The description of an asset failed. The asset itself is stored and processed normally.

Category: `processing`. HTTP 502. Retryable: false.

This code is not thrown by an API call. It appears as `description.errorCode` in a progress snapshot (JSON and SSE) and in a `description.failed` webhook. `state`, `terminal`, and the versions of the asset are not affected by it: a failed description never turns a ready asset into a failed one.

The provider message (which can name a key, a project, or a quota) is not part of progress events, webhooks, or `description.error`. That field stores the catalog message only.

- retry_description: `POST /files/:assetId/describe` runs the description again. Check `FILEVORA_GEMINI_API_KEY` and the provider quota first.
