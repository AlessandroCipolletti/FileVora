# FILE_NOT_FOUND

No object matched {fileId}_original.* for this tenant. File ids are not listed from Redis.

Category: `storage`. HTTP 404. Retryable: false.

The id is missing from filevora_assets for this tenant. Redis is not a file registry.

- check_id: Use the fileId returned when the upload was created, and confirm the original object is in this tenant prefix.

