import { action, resolution, type ErrorSpec } from './helpers.js';

export const configErrors = {
  BULK_ATOMIC_REFUSED: {
    httpStatus: 409,
    category: 'config',
    retryable: false,
    message: 'atomic bulk mode is only supported for metadata-only operations.',
    resolution: resolution(
      'docs/errors/BULK_ATOMIC_REFUSED.md',
      'atomic: true was requested for an operation that touches storage or processing.',
      [
        action(
          'disable_atomic',
          'Omit atomic or use tags, attrs, favorite, or libraryHidden only.',
        ),
      ],
    ),
  },
  BULK_SELECTION_CHANGED: {
    httpStatus: 409,
    category: 'config',
    retryable: false,
    message:
      'The filter snapshot no longer matches expectedCount. No files were changed.',
    resolution: resolution(
      'docs/errors/BULK_SELECTION_CHANGED.md',
      'Bulk filter selections require an exact expectedCount guard before mutation.',
      [
        action(
          'refresh_count',
          'Re-list the files, update expectedCount, and retry the bulk request.',
        ),
      ],
    ),
  },
  RETENTION_POLICY_UNSAFE: {
    httpStatus: 400,
    category: 'config',
    retryable: false,
    message:
      'The retention policy could delete data without an explicit safe rule.',
    resolution: resolution(
      'docs/errors/RETENTION_POLICY_UNSAFE.md',
      'Inactivity deletion needs an evidence source, and age-based deletion must be explicitly enabled. Dry-run before a real sweep.',
      [
        action(
          'dry_run',
          'Run a retention dry-run and review filesEligible before deleting.',
        ),
      ],
    ),
  },
  INVALID_CONFIG: {
    httpStatus: 500,
    category: 'config',
    retryable: false,
    message: 'The Filevora configuration is invalid.',
    resolution: resolution(
      'docs/errors/INVALID_CONFIG.md',
      'Typed options and FILEVORA_* variables failed schema validation or contradict each other.',
      [
        action(
          'validate',
          'Run config validation and fix the reported field.',
          'npx filevora config validate --json',
        ),
      ],
      'npx filevora config validate --json',
    ),
  },
  UNSAFE_PRODUCTION_CONFIG: {
    httpStatus: 500,
    category: 'config',
    retryable: false,
    message:
      'Production SQLite metadata requires an explicit single-host acknowledgement.',
    resolution: resolution(
      'docs/errors/UNSAFE_PRODUCTION_CONFIG.md',
      'Production SQLite metadata must set FILEVORA_SINGLE_HOST_ACK=true. Object storage is S3.',
      [
        action(
          'ack_storage',
          'Set FILEVORA_SINGLE_HOST_ACK=true only when one host uses that SQLite file. Object bytes stay in S3.',
        ),
      ],
      'npx filevora config validate --json',
    ),
  },
  WEBHOOK_REJECTED: {
    httpStatus: 400,
    category: 'config',
    retryable: false,
    message: 'The webhook URL was rejected.',
    resolution: resolution(
      'docs/errors/WEBHOOK_REJECTED.md',
      'Webhook targets must be HTTPS in production. Loopback and private addresses are rejected so the worker cannot be used as a proxy.',
      [action('public_https', 'Register an HTTPS endpoint that you control.')],
    ),
  },
  DESCRIPTION_NOT_CONFIGURED: {
    httpStatus: 422,
    category: 'config',
    retryable: false,
    message:
      'A description cannot be created without a Gemini API key. Set FILEVORA_GEMINI_API_KEY.',
    resolution: resolution(
      'docs/errors/DESCRIPTION_NOT_CONFIGURED.md',
      'Filevora sends the asset to Google Gemini only when a key is configured. The asset itself is still stored.',
      [
        action(
          'set_gemini_key',
          'Set FILEVORA_GEMINI_API_KEY to a Google AI Studio key, then retry the description.',
          'export FILEVORA_GEMINI_API_KEY=your-key',
        ),
      ],
    ),
  },
  LIST_QUERY_INVALID: {
    httpStatus: 400,
    category: 'config',
    retryable: false,
    message:
      'A list filter is invalid. The error names the parameter and the values it accepts.',
    resolution: resolution(
      'docs/errors/LIST_QUERY_INVALID.md',
      'GET /files rejects an unknown type, sort, date, or range instead of ignoring it.',
      [
        action(
          'fix_list_query',
          'Read the parameter named in the error. type is image, video, document, or audio. sort is created, updated, size, or filename. order is asc or desc.',
        ),
      ],
    ),
  },
  SEMANTIC_SEARCH_QUERY_INVALID: {
    httpStatus: 400,
    category: 'config',
    retryable: false,
    message:
      'A search field is invalid. The error names the field and the constraint it breaks.',
    resolution: resolution(
      'docs/errors/SEMANTIC_SEARCH_QUERY_INVALID.md',
      'POST /files/semantic-search rejects an empty or oversized query, a minScore outside 0 to 1, a maxResults outside 1 to 1000, an invalid filter, or a cursor that belongs to another query.',
      [
        action(
          'fix_semantic_search_query',
          'Read the field named in the error. query is 1 to 2000 characters, minScore is 0 to 1, maxResults is 1 to 1000. Keep the query, minScore, maxResults, and every filter unchanged when you pass nextCursor, or omit cursor to start over.',
        ),
      ],
    ),
  },
  TRASH_DISABLED: {
    httpStatus: 409,
    category: 'config',
    retryable: false,
    message: 'Trash is disabled for this request. Nothing was saved.',
    resolution: resolution(
      'docs/errors/TRASH_DISABLED.md',
      'The request policy set trashEnabled to false. DELETE without permanent=true still purges. Explicit trash, restore, and empty-trash write nothing. Omitting trashEnabled keeps the explicit routes available.',
      [
        action(
          'omit_or_enable',
          'Omit policy.trashEnabled to keep explicit trash, or set it to true when this tenant should soft-delete.',
        ),
      ],
    ),
  },
  FOLDERS_DISABLED: {
    httpStatus: 409,
    category: 'config',
    retryable: false,
    message: 'Folders are disabled. Nothing was saved.',
    resolution: resolution(
      'docs/errors/FOLDERS_DISABLED.md',
      'FILEVORA_FOLDERS is false (defaults.folders). Setting a parent or calling a folder route persists nothing.',
      [
        action(
          'enable_folders',
          'Set FILEVORA_FOLDERS=true after filevora migrate. Existing files stay at the root.',
        ),
      ],
    ),
  },
  FOLDER_CYCLE: {
    httpStatus: 409,
    category: 'config',
    retryable: false,
    message: 'A folder cannot move under itself or a descendant.',
    resolution: resolution(
      'docs/errors/FOLDER_CYCLE.md',
      'The destination is the folder itself or a folder inside it. The move was not applied.',
      [
        action(
          'choose_parent',
          'Pick a parent that is not this folder or one of its descendants. Null is the root.',
        ),
      ],
    ),
  },
  FOLDER_NAME_TAKEN: {
    httpStatus: 409,
    category: 'config',
    retryable: false,
    message: 'A folder with that name already exists here.',
    resolution: resolution(
      'docs/errors/FOLDER_NAME_TAKEN.md',
      'Sibling folder names are unique under the same parent, including the root. The name was not saved.',
      [
        action(
          'rename',
          'Choose a different name, or move the existing folder first.',
        ),
      ],
    ),
  },
  FOLDER_NAME_INVALID: {
    httpStatus: 400,
    category: 'config',
    retryable: false,
    message:
      'The folder name is empty, too long, or contains a forbidden character.',
    resolution: resolution(
      'docs/errors/FOLDER_NAME_INVALID.md',
      'After trim, a folder name must be 1 to 255 characters and must not be ".", "..", contain a slash or backslash, or contain a control character.',
      [
        action(
          'fix_name',
          'Send a trimmed name without slashes, backslashes, or control characters.',
        ),
      ],
    ),
  },
  FOLDER_TOO_DEEP: {
    httpStatus: 422,
    category: 'config',
    retryable: false,
    message: 'The folder tree is deeper than 32 levels.',
    resolution: resolution(
      'docs/errors/FOLDER_TOO_DEEP.md',
      'Depth is 1-based from the root. The 32nd nested folder is allowed. The 33rd, or a move that would push a descendant past 32, is rejected.',
      [
        action(
          'flatten',
          'Move the folder closer to the root, or shorten the chain.',
        ),
      ],
    ),
  },
  SMART_CROP_DISABLED: {
    httpStatus: 409,
    category: 'config',
    retryable: false,
    message: 'Smart crop is disabled. Nothing was saved.',
    resolution: resolution(
      'docs/errors/SMART_CROP_DISABLED.md',
      'FILEVORA_SMART_CROP_ENABLED is false. Setting a focus point or clearing it persists nothing.',
      [
        action(
          'enable_smart_crop',
          'Set FILEVORA_SMART_CROP_ENABLED=true after filevora migrate.',
        ),
      ],
    ),
  },
  FOCUS_INVALID: {
    httpStatus: 400,
    category: 'config',
    retryable: false,
    message: 'The focus point must be two finite numbers from 0 to 1.',
    resolution: resolution(
      'docs/errors/FOCUS_INVALID.md',
      'x and y are fractions of the image width and height. Values outside that range, or that are not finite numbers, are rejected. Nothing was saved.',
      [
        action(
          'fix_point',
          'Send { x, y } with both numbers finite and from 0 to 1, or null to clear the point.',
        ),
      ],
    ),
  },
  FILE_NAME_INVALID: {
    httpStatus: 400,
    category: 'config',
    retryable: false,
    message:
      'The file name is empty, too long, or contains a forbidden character.',
    resolution: resolution(
      'docs/errors/FILE_NAME_INVALID.md',
      'A public file name uses the same rules as a folder name. A dot inside a name such as report.pdf is valid. The name was not written.',
      [
        action(
          'fix_name',
          'Send a trimmed name of 1 to 255 characters without slashes, backslashes, or control characters.',
        ),
      ],
    ),
  },
} as const satisfies Record<string, ErrorSpec>;
