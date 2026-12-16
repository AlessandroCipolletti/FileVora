# Errors Reference

Every SDK error is an instance of `FileSdkError` with a stable `code`, `httpStatus`, `requestId`, and `documentationPath` (`docs/errors/<CODE>.md`). Sensitive values (secrets, database URLs, S3 keys) are never included in error messages or logs.

## Error codes

<!-- errors:start -->
| Code | HTTP | Retryable |
| --- | --- | --- |
| [`ARCHIVE_TOO_LARGE`](../errors/ARCHIVE_TOO_LARGE.md) | 413 | no |
| [`BULK_ATOMIC_REFUSED`](../errors/BULK_ATOMIC_REFUSED.md) | 409 | no |
| [`BULK_SELECTION_CHANGED`](../errors/BULK_SELECTION_CHANGED.md) | 409 | no |
| [`BULK_TOO_LARGE`](../errors/BULK_TOO_LARGE.md) | 413 | no |
| [`CANCELLED`](../errors/CANCELLED.md) | 409 | no |
| [`CHECKSUM_MISMATCH`](../errors/CHECKSUM_MISMATCH.md) | 422 | no |
| [`DEDUP_NOT_ALLOWED`](../errors/DEDUP_NOT_ALLOWED.md) | 403 | no |
| [`DELIVERY_BAD_SIGNATURE`](../errors/DELIVERY_BAD_SIGNATURE.md) | 403 | no |
| [`DELIVERY_EXPIRED`](../errors/DELIVERY_EXPIRED.md) | 403 | no |
| [`DELIVERY_IP_DENIED`](../errors/DELIVERY_IP_DENIED.md) | 403 | no |
| [`DELIVERY_MALFORMED`](../errors/DELIVERY_MALFORMED.md) | 403 | no |
| [`DELIVERY_NOT_FOUND`](../errors/DELIVERY_NOT_FOUND.md) | 403 | no |
| [`DELIVERY_PRIVATE`](../errors/DELIVERY_PRIVATE.md) | 403 | no |
| [`DELIVERY_REVOKED`](../errors/DELIVERY_REVOKED.md) | 403 | no |
| [`DESCRIPTION_FAILED`](../errors/DESCRIPTION_FAILED.md) | 502 | no |
| [`DESCRIPTION_NOT_CONFIGURED`](../errors/DESCRIPTION_NOT_CONFIGURED.md) | 422 | no |
| [`EMBEDDING_UNAVAILABLE`](../errors/EMBEDDING_UNAVAILABLE.md) | 503 | yes |
| [`EVENTS_CURSOR_EXPIRED`](../errors/EVENTS_CURSOR_EXPIRED.md) | 410 | no |
| [`FFMPEG_FAILED`](../errors/FFMPEG_FAILED.md) | 422 | no |
| [`FFMPEG_NOT_FOUND`](../errors/FFMPEG_NOT_FOUND.md) | 501 | no |
| [`FILE_NAME_INVALID`](../errors/FILE_NAME_INVALID.md) | 400 | no |
| [`FILE_NOT_FOUND`](../errors/FILE_NOT_FOUND.md) | 404 | no |
| [`FILE_TOO_LARGE`](../errors/FILE_TOO_LARGE.md) | 413 | no |
| [`FOCUS_INVALID`](../errors/FOCUS_INVALID.md) | 400 | no |
| [`FOLDER_CYCLE`](../errors/FOLDER_CYCLE.md) | 409 | no |
| [`FOLDER_NAME_INVALID`](../errors/FOLDER_NAME_INVALID.md) | 400 | no |
| [`FOLDER_NAME_TAKEN`](../errors/FOLDER_NAME_TAKEN.md) | 409 | no |
| [`FOLDER_NOT_FOUND`](../errors/FOLDER_NOT_FOUND.md) | 404 | no |
| [`FOLDER_TOO_DEEP`](../errors/FOLDER_TOO_DEEP.md) | 422 | no |
| [`FOLDERS_DISABLED`](../errors/FOLDERS_DISABLED.md) | 409 | no |
| [`FORBIDDEN`](../errors/FORBIDDEN.md) | 403 | no |
| [`HLS_UNSUPPORTED_SOURCE`](../errors/HLS_UNSUPPORTED_SOURCE.md) | 422 | no |
| [`IDEMPOTENCY_CONFLICT`](../errors/IDEMPOTENCY_CONFLICT.md) | 409 | no |
| [`INVALID_CONFIG`](../errors/INVALID_CONFIG.md) | 500 | no |
| [`INVALID_RECIPE`](../errors/INVALID_RECIPE.md) | 400 | no |
| [`JOB_NOT_RETRYABLE`](../errors/JOB_NOT_RETRYABLE.md) | 409 | no |
| [`JOB_VERSION_UNSUPPORTED`](../errors/JOB_VERSION_UNSUPPORTED.md) | 409 | no |
| [`LIST_QUERY_INVALID`](../errors/LIST_QUERY_INVALID.md) | 400 | no |
| [`MALWARE_DETECTED`](../errors/MALWARE_DETECTED.md) | 422 | no |
| [`MALWARE_SCAN_FAILED`](../errors/MALWARE_SCAN_FAILED.md) | 503 | yes |
| [`MCP_IDENTITY_REQUIRED`](../errors/MCP_IDENTITY_REQUIRED.md) | 401 | no |
| [`MIME_MISMATCH`](../errors/MIME_MISMATCH.md) | 415 | no |
| [`NOT_FOUND`](../errors/NOT_FOUND.md) | 404 | no |
| [`OCR_NOT_CONFIGURED`](../errors/OCR_NOT_CONFIGURED.md) | 422 | no |
| [`PDF_ENCRYPTED`](../errors/PDF_ENCRYPTED.md) | 422 | no |
| [`PROCESSING_TIMEOUT`](../errors/PROCESSING_TIMEOUT.md) | 504 | yes |
| [`PROCESSOR_UNAVAILABLE`](../errors/PROCESSOR_UNAVAILABLE.md) | 501 | no |
| [`QUOTA_EXCEEDED`](../errors/QUOTA_EXCEEDED.md) | 429 | no |
| [`RATE_LIMITED`](../errors/RATE_LIMITED.md) | 429 | yes |
| [`REMOTE_URL_BLOCKED`](../errors/REMOTE_URL_BLOCKED.md) | 400 | no |
| [`REMOTE_URL_CREDENTIALS`](../errors/REMOTE_URL_CREDENTIALS.md) | 400 | no |
| [`REMOTE_URL_HOST`](../errors/REMOTE_URL_HOST.md) | 400 | no |
| [`REMOTE_URL_PORT`](../errors/REMOTE_URL_PORT.md) | 400 | no |
| [`REMOTE_URL_REDIRECT`](../errors/REMOTE_URL_REDIRECT.md) | 400 | no |
| [`REMOTE_URL_SCHEME`](../errors/REMOTE_URL_SCHEME.md) | 400 | no |
| [`REMOTE_URL_TIMEOUT`](../errors/REMOTE_URL_TIMEOUT.md) | 504 | yes |
| [`RETENTION_POLICY_UNSAFE`](../errors/RETENTION_POLICY_UNSAFE.md) | 400 | no |
| [`SCHEMA_VALIDATION_FAILED`](../errors/SCHEMA_VALIDATION_FAILED.md) | 422 | no |
| [`SEMANTIC_SEARCH_QUERY_INVALID`](../errors/SEMANTIC_SEARCH_QUERY_INVALID.md) | 400 | no |
| [`SMART_CROP_DISABLED`](../errors/SMART_CROP_DISABLED.md) | 409 | no |
| [`SMART_CROP_UNSUPPORTED`](../errors/SMART_CROP_UNSUPPORTED.md) | 422 | no |
| [`STORAGE_UNAVAILABLE`](../errors/STORAGE_UNAVAILABLE.md) | 503 | yes |
| [`TRANSFORM_REJECTED`](../errors/TRANSFORM_REJECTED.md) | 400 | no |
| [`TRASH_DISABLED`](../errors/TRASH_DISABLED.md) | 409 | no |
| [`TRASH_EXPIRED`](../errors/TRASH_EXPIRED.md) | 410 | no |
| [`TRASH_INCOMPLETE_UPLOAD`](../errors/TRASH_INCOMPLETE_UPLOAD.md) | 409 | no |
| [`UNAUTHORIZED`](../errors/UNAUTHORIZED.md) | 401 | no |
| [`UNSAFE_PRODUCTION_CONFIG`](../errors/UNSAFE_PRODUCTION_CONFIG.md) | 500 | no |
| [`UNSUPPORTED_MIME`](../errors/UNSUPPORTED_MIME.md) | 415 | no |
| [`UPLOAD_EXPIRED`](../errors/UPLOAD_EXPIRED.md) | 410 | no |
| [`UPLOAD_PART_MISSING`](../errors/UPLOAD_PART_MISSING.md) | 409 | yes |
| [`UPLOAD_SIZE_MISMATCH`](../errors/UPLOAD_SIZE_MISMATCH.md) | 422 | no |
| [`WEBHOOK_DELIVERY_FAILED`](../errors/WEBHOOK_DELIVERY_FAILED.md) | 502 | yes |
| [`WEBHOOK_REJECTED`](../errors/WEBHOOK_REJECTED.md) | 400 | no |
| [`WORKER_UNSUPPORTED_RUNTIME`](../errors/WORKER_UNSUPPORTED_RUNTIME.md) | 501 | no |
<!-- errors:end -->
