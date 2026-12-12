# TRASH_INCOMPLETE_UPLOAD

Only verified uploads can be moved to trash.

Category: `upload`. HTTP 409. Retryable: false.

Trash requires a completed, verified upload. Abort an in-progress upload with the upload abort API instead.

- abort_or_finish: Call POST /uploads/:uploadId/abort, or finish the upload and then trash the file.
