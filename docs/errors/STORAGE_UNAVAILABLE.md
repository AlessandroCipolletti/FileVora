# STORAGE_UNAVAILABLE

Object storage is unavailable.

Category: `storage`. HTTP 503. Retryable: true.

The storage driver could not read, write, or delete the object.

- check_storage: Check the S3 credentials, bucket, and endpoint.

Verify: `npx filevora doctor --json`

