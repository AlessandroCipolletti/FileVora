import { action, resolution, type ErrorSpec } from './helpers.js';

export const quotaErrors = {
  QUOTA_EXCEEDED: {
    httpStatus: 429,
    category: 'quota',
    retryable: false,
    message: 'The tenant storage quota would be exceeded.',
    resolution: resolution(
      'docs/errors/QUOTA_EXCEEDED.md',
      'The reserved and stored bytes for this tenant are above FILEVORA_TENANT_QUOTA_BYTES or the policy quota.',
      [
        action(
          'raise_quota',
          'Raise the tenant quota or delete unneeded files.',
        ),
      ],
    ),
  },
  RATE_LIMITED: {
    httpStatus: 429,
    category: 'quota',
    retryable: true,
    message: 'Too many requests. Slow down and retry later.',
    resolution: resolution(
      'docs/errors/RATE_LIMITED.md',
      'An MCP client exceeded FILEVORA_MCP_RATE_LIMIT_PER_MINUTE or FILEVORA_MCP_MAX_CONCURRENT_OPERATIONS for its principal (HTTP, shared across all instances through Redis) or process (stdio), or the limit store was unavailable with FILEVORA_MCP_LIMITS_ON_REDIS_ERROR=deny.',
      [
        action(
          'wait_and_retry',
          'Wait retryAfterSeconds, then retry; reduce tool-call loops.',
        ),
        action(
          'raise_limit',
          'Raise FILEVORA_MCP_RATE_LIMIT_PER_MINUTE or limits.rateLimitPerMinute if the host can afford the load.',
        ),
      ],
    ),
  },
  ARCHIVE_TOO_LARGE: {
    httpStatus: 413,
    category: 'quota',
    retryable: false,
    message:
      'The archive exceeds archive.maxFiles or archive.maxBytes for this tenant.',
    resolution: resolution(
      'docs/errors/ARCHIVE_TOO_LARGE.md',
      'createArchive refused the selection because it is larger than configured archive limits.',
      [
        action(
          'narrow_selection',
          'Reduce the file list or filter, or split into multiple archives.',
        ),
        action(
          'raise_limit',
          'Raise FILEVORA_ARCHIVE_MAX_FILES or FILEVORA_ARCHIVE_MAX_BYTES if policy allows.',
        ),
      ],
    ),
  },
  BULK_TOO_LARGE: {
    httpStatus: 413,
    category: 'quota',
    retryable: false,
    message: 'The bulk selection exceeds bulk.maxItems for this server.',
    resolution: resolution(
      'docs/errors/BULK_TOO_LARGE.md',
      'The resolved id list is longer than bulk.maxItems.',
      [
        action(
          'narrow_selection',
          'Use a smaller id list or tighter filter, or run multiple bulk jobs.',
        ),
        action(
          'raise_limit',
          'Raise FILEVORA_BULK_MAX_ITEMS if policy allows.',
        ),
      ],
    ),
  },
} as const satisfies Record<string, ErrorSpec>;
