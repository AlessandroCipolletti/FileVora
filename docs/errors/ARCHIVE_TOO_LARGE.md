# ARCHIVE_TOO_LARGE

The archive exceeds archive.maxFiles or archive.maxBytes for this tenant.

Category: `quota`. HTTP 413. Retryable: false.

createArchive refused the selection because it is larger than configured archive limits.

- narrow_selection: Reduce the file list or filter, or split into multiple archives.
- raise_limit: Raise FILEVORA_ARCHIVE_MAX_FILES or FILEVORA_ARCHIVE_MAX_BYTES if policy allows.

