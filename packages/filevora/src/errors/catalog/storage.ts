import { action, resolution, doctor, type ErrorSpec } from './helpers.js';

export const storageErrors = {
  STORAGE_UNAVAILABLE: {
    httpStatus: 503,
    category: 'storage',
    retryable: true,
    message: 'Object storage is unavailable.',
    resolution: resolution(
      'docs/errors/STORAGE_UNAVAILABLE.md',
      'The storage driver could not read, write, or delete the object.',
      [
        action(
          'check_storage',
          'Check the S3 credentials, bucket, and endpoint.',
        ),
      ],
      doctor,
    ),
  },
  FILE_NOT_FOUND: {
    httpStatus: 404,
    category: 'storage',
    retryable: false,
    message:
      'No object matched {fileId}_original.* for this tenant. File ids are not listed from Redis.',
    resolution: resolution(
      'docs/errors/FILE_NOT_FOUND.md',
      'The id is missing from filevora_assets for this tenant. Redis is not a file registry.',
      [
        action(
          'check_id',
          'Use the fileId returned when the upload was created, and confirm the original object is in this tenant prefix.',
        ),
      ],
    ),
  },
  TRASH_EXPIRED: {
    httpStatus: 410,
    category: 'storage',
    retryable: false,
    message: 'The trash retention window for this file has ended.',
    resolution: resolution(
      'docs/errors/TRASH_EXPIRED.md',
      'Restore is only allowed while now is before purge_after. After that time the file can only be purged, even if the automatic sweep has not run yet.',
      [
        action(
          'purge_or_wait',
          'Call purge on the file id, or wait for the cleanup loop to permanently delete expired trash.',
        ),
      ],
    ),
  },
  EVENTS_CURSOR_EXPIRED: {
    httpStatus: 410,
    category: 'storage',
    retryable: false,
    message: 'The event cursor is older than the retention window.',
    resolution: resolution(
      'docs/errors/EVENTS_CURSOR_EXPIRED.md',
      'Event-log rows older than events.retentionDays are pruned. Resynchronize from current file state instead of continuing from this cursor.',
      [
        action(
          'resync',
          'List current files (and trash if needed), store a fresh cursor from listEvents without after, then resume polling.',
        ),
      ],
    ),
  },
  FOLDER_NOT_FOUND: {
    httpStatus: 404,
    category: 'storage',
    retryable: false,
    message: 'The folder was not found in this tenant.',
    resolution: resolution(
      'docs/errors/FOLDER_NOT_FOUND.md',
      'The parent is missing, belongs to another tenant, or is trashed when the request asked for a live folder.',
      [
        action(
          'check_id',
          'Use a folder id from this tenant. Pass trashed=only to read a trashed folder.',
        ),
      ],
    ),
  },
} as const satisfies Record<string, ErrorSpec>;
