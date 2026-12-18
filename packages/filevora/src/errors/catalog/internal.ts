import { action, resolution, type ErrorSpec } from './helpers.js';

export const internalErrors = {
  NOT_FOUND: {
    httpStatus: 404,
    category: 'internal',
    retryable: false,
    message: 'The file or session was not found in this tenant.',
    resolution: resolution(
      'docs/errors/NOT_FOUND.md',
      'The id is unknown, belongs to another tenant, or was deleted. Cross-tenant access returns not found so existence is not leaked.',
      [
        action(
          'check_id',
          'Use the file id returned at upload time for this tenant.',
        ),
      ],
    ),
  },
} as const satisfies Record<string, ErrorSpec>;
