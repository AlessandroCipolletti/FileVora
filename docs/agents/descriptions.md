# Asset descriptions

Human guide: [docs/descriptions.md](../descriptions.md).

- Descriptions run only when `FILEVORA_GEMINI_API_KEY` is set. Without it, `describe: true` returns `DESCRIPTION_NOT_CONFIGURED`. The database is already required.
- `setDescriptionAdmit` from `filevora/server` runs in the worker immediately before Gemini, after a source copy exists and before the request is sent. Return `{ accept: false }` to skip Gemini. Return `{ accept: true, release }` after reserving a slot; `release` runs only when that description does not finish. The function is not an environment variable. Call it in the worker process before `startWorker`. A webhook after the description ran is not this gate.
- `describe: true` without `FILEVORA_GEMINI_API_KEY` returns `DESCRIPTION_NOT_CONFIGURED`. The message names that variable.
- Omit `describe` to use `FILEVORA_DESCRIBE_FILES` (default false). `describe: false` wins over a true default.
- Pass `describe` on `POST /uploads`, `POST /files/from-url`, `POST /uploads/direct`, `POST /uploads/direct/:uploadId/complete`, `POST /files/merge-pdf`, and `POST /files/:id/split`.
- `POST /files/:fileId/describe` retriggers. `GET /files/:id` includes `description` (`long`, `short`, `status`, `error`, `describedAt`, `model`, `tags`). `GET /files` tag filters do not need a Gemini key. `q`, `descriptionStatus`, and `hasDescription` do. See `docs/agents/list.md`.
- Status `failed` does not change `processing_state`. The job uses BullMQ and does not block asset creation.
- Model default is `gemini-3.5-flash-lite` (`FILEVORA_GEMINI_MODEL`). Video proxy height is `FILEVORA_DESCRIBE_VIDEO_HEIGHT` (default 720).
- Tags: image/video `subject|action|style|purpose|emotion`. Audio `kind|language`. PDF/text `subject|purpose|language`.
- Privacy: a smaller derivative (or the original for PDF/text) is sent to Google only when a description runs. The key is not logged. Uploaded Gemini files are deleted.
- Progress: an asset that asked for a description has `description: { status: pending | done | failed, terminal, errorCode? }` in the progress JSON, the SSE events, and webhook bodies. `errorCode` is `DESCRIPTION_FAILED` and never the provider message. `state` and `terminal` still describe processing only, and a failed description never changes them.
- SSE stays open until `description.terminal` for assets that asked for a description. Assets without one close at the processing terminal event. Webhook events `description.completed` and `description.failed` are sent once per finished description.
- Every processing path starts the description, so a stored `pending` status with no job should not happen. If you find one, report it as a bug (`docs/agents/feedback-and-contributions.md`). Assets stuck from before this change recover with `POST /files/:fileId/describe`.
