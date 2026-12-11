# DESCRIPTION_FAILED

The description failed. The asset itself is stored and processed normally.

Category: `processing`. HTTP 502. Retryable: false.

This code appears as description.errorCode in progress snapshots and description.failed webhooks. It never replaces the processing state. description.error stores this catalog message, never the provider reply.

- retry_description: POST /files/:fileId/describe runs the description again. Check FILEVORA_GEMINI_API_KEY and the provider quota first.

