const ERROR_CATEGORIES = [
  'config',
  'auth',
  'upload',
  'storage',
  'processing',
  'quota',
  'internal',
] as const;

export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

export interface ErrorAction {
  id: string;
  description: string;
  command?: string;
  safeToAutomate: boolean;
}

export interface ErrorResolution {
  explanation: string;
  actions: ErrorAction[];
  documentationPath: string;
  verifyCommand?: string;
}

export interface ErrorSpec {
  httpStatus: number;
  category: ErrorCategory;
  retryable: boolean;
  message: string;
  resolution: ErrorResolution;
}

const doctor = 'npx filevora doctor --json';

function resolution(
  documentationPath: string,
  explanation: string,
  actions: ErrorAction[],
  verifyCommand?: string,
): ErrorResolution {
  return {
    explanation,
    actions,
    documentationPath,
    ...(verifyCommand ? { verifyCommand } : {}),
  };
}

function action(
  id: string,
  description: string,
  command?: string,
): ErrorAction {
  return {
    id,
    description,
    safeToAutomate: false,
    ...(command ? { command } : {}),
  };
}

/**
 * Stable error catalog. Do not rename codes.
 */
export const ERROR_CATALOG = {
  UNAUTHORIZED: {
    httpStatus: 401,
    category: 'auth',
    retryable: false,
    message: 'Authentication is required.',
    resolution: resolution(
      'docs/errors/UNAUTHORIZED.md',
      'The host authenticate callback returned no principal.',
      [
        action(
          'authenticate',
          'Sign the user in before calling the file route.',
        ),
      ],
    ),
  },
  FORBIDDEN: {
    httpStatus: 403,
    category: 'auth',
    retryable: false,
    message: 'The principal is not allowed to perform this operation.',
    resolution: resolution(
      'docs/errors/FORBIDDEN.md',
      'The host authorize callback rejected this operation.',
      [
        action(
          'authorize',
          'Update the application authorization rule for this principal and operation.',
        ),
      ],
    ),
  },
  DEDUP_NOT_ALLOWED: {
    httpStatus: 403,
    category: 'auth',
    retryable: false,
    message: 'This duplicate-handling mode is not allowed for the caller.',
    resolution: resolution(
      'docs/errors/DEDUP_NOT_ALLOWED.md',
      'The upload policy forbids the resolved dedup mode (store, share, or return-existing).',
      [
        action(
          'policy',
          'Change dedup.mode, onDuplicate, or UploadPolicy.dedup / dedupForbid.',
        ),
      ],
    ),
  },
  MCP_IDENTITY_REQUIRED: {
    httpStatus: 401,
    category: 'auth',
    retryable: false,
    message:
      'This MCP tool needs a tenant configured on the server; tools never accept tenantId, ownerId, or env arguments.',
    resolution: resolution(
      'docs/errors/MCP_IDENTITY_REQUIRED.md',
      'A filevora mcp data tool was called on a server started without a tenant.',
      [
        action(
          'configure_tenant',
          'Start `filevora mcp --tenant <tenantId> [--principal <id>] [--owner <ownerId>]`, or set `FILEVORA_MCP_TENANT` (optionally `FILEVORA_MCP_PRINCIPAL`, `FILEVORA_MCP_OWNER`) in the server environment.',
        ),
        action(
          'use_http_auth',
          'Over HTTP, return the tenant from the host `authenticate` callback.',
        ),
      ],
    ),
  },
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
  FILE_TOO_LARGE: {
    httpStatus: 413,
    category: 'upload',
    retryable: false,
    message: 'The file is larger than the configured maximum.',
    resolution: resolution(
      'docs/errors/FILE_TOO_LARGE.md',
      'The declared or actual size exceeds maxFileBytes.',
      [
        action(
          'raise_limit',
          'Raise FILEVORA_MAX_FILE_BYTES only if the host can store and process that size.',
        ),
      ],
    ),
  },
  UNSUPPORTED_MIME: {
    httpStatus: 415,
    category: 'upload',
    retryable: false,
    message: 'The file type is not allowed.',
    resolution: resolution(
      'docs/errors/UNSUPPORTED_MIME.md',
      'The sniffed type is outside the server allow list. Client extensions are not trusted.',
      [
        action(
          'allow_type',
          'Add the sniffed MIME type to the server allow list if the product should accept it.',
        ),
      ],
    ),
  },
  MIME_MISMATCH: {
    httpStatus: 415,
    category: 'upload',
    retryable: false,
    message: 'The declared file type does not match the sniffed bytes.',
    resolution: resolution(
      'docs/errors/MIME_MISMATCH.md',
      'The upload declared a MIME type that contradicts the byte signature.',
      [
        action(
          'resend',
          'Upload the file with a declared type that matches its contents.',
        ),
      ],
    ),
  },
  UPLOAD_EXPIRED: {
    httpStatus: 410,
    category: 'upload',
    retryable: false,
    message: 'The upload has expired.',
    resolution: resolution(
      'docs/errors/UPLOAD_EXPIRED.md',
      'The upload TTL elapsed before completion. Parts from that upload are not reusable.',
      [
        action(
          'new_upload',
          'Create a new upload and send the remaining bytes under the new id.',
        ),
      ],
    ),
  },
  UPLOAD_PART_MISSING: {
    httpStatus: 409,
    category: 'upload',
    retryable: true,
    message: 'One or more upload parts are missing.',
    resolution: resolution(
      'docs/errors/UPLOAD_PART_MISSING.md',
      'Completion was requested before every part was stored and verified.',
      [
        action(
          'resume',
          'List the session parts and upload only the missing part numbers.',
        ),
      ],
    ),
  },
  UPLOAD_SIZE_MISMATCH: {
    httpStatus: 422,
    category: 'upload',
    retryable: false,
    message: 'The stored object size does not match the authorized size.',
    resolution: resolution(
      'docs/errors/UPLOAD_SIZE_MISMATCH.md',
      'The concatenated parts are a different length than the size authorized at session creation.',
      [
        action(
          'restart',
          'Abort the session and upload the file again with the correct size.',
        ),
      ],
    ),
  },
  CHECKSUM_MISMATCH: {
    httpStatus: 422,
    category: 'upload',
    retryable: false,
    message: 'The stored checksum does not match the expected checksum.',
    resolution: resolution(
      'docs/errors/CHECKSUM_MISMATCH.md',
      'SHA-256 of the assembled object differs from the checksum supplied by the client.',
      [
        action(
          'reupload',
          'Upload the file again. Do not ignore a checksum mismatch.',
        ),
      ],
    ),
  },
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
  WORKER_UNSUPPORTED_RUNTIME: {
    httpStatus: 501,
    category: 'processing',
    retryable: false,
    message: 'This runtime cannot host a persistent Filevora worker.',
    resolution: resolution(
      'docs/errors/WORKER_UNSUPPORTED_RUNTIME.md',
      'Serverless and edge runtimes cannot keep a durable child worker. Use a long-running Node host or distributed workers.',
      [
        action(
          'move_worker',
          'Run the app on a long-running Node server, or set FILEVORA_PROCESSING_MODE=distributed and deploy npx filevora worker separately.',
        ),
      ],
      doctor,
    ),
  },
  FFMPEG_NOT_FOUND: {
    httpStatus: 501,
    category: 'processing',
    retryable: false,
    message: 'Video processing requires an FFmpeg executable.',
    resolution: resolution(
      'docs/errors/FFMPEG_NOT_FOUND.md',
      'The configured FFmpeg or ffprobe path is not an executable. Filevora does not download binaries.',
      [
        action(
          'install_ffmpeg',
          'Install FFmpeg and ffprobe for the operating system.',
        ),
        action(
          'set_path',
          'Set FILEVORA_FFMPEG_PATH and FILEVORA_FFPROBE_PATH to the executables.',
        ),
      ],
      doctor,
    ),
  },
  FFMPEG_FAILED: {
    httpStatus: 422,
    category: 'processing',
    retryable: false,
    message: 'FFmpeg failed while processing media.',
    resolution: resolution(
      'docs/errors/FFMPEG_FAILED.md',
      'The spawned FFmpeg process exited with an error. Arguments come from the validated recipe, not from the user.',
      [
        action(
          'inspect_media',
          'Probe the original with ffprobe. Reject corrupt or unsupported codecs.',
        ),
      ],
      doctor,
    ),
  },
  /** @experimental Raised by HLS output (ADR 0030). */
  HLS_UNSUPPORTED_SOURCE: {
    httpStatus: 422,
    category: 'processing',
    retryable: false,
    message: 'The source cannot be packaged as HLS.',
    resolution: resolution(
      'docs/errors/HLS_UNSUPPORTED_SOURCE.md',
      'HLS output needs a video stream with a picture at least 16 px on its short side and a frame size H.264 can carry (extreme panoramas exceed every level). Audio-only files and images are not supported.',
      [
        action('use_audio_preset', 'Use an audio preset for audio-only files.'),
        action(
          'inspect_media',
          'Check the upload is a real video (ffprobe shows a video stream).',
        ),
      ],
    ),
  },
  PROCESSING_TIMEOUT: {
    httpStatus: 504,
    category: 'processing',
    retryable: true,
    message: 'Processing exceeded the job timeout.',
    resolution: resolution(
      'docs/errors/PROCESSING_TIMEOUT.md',
      'The job ran longer than FILEVORA_JOB_TIMEOUT_SECONDS or the per-recipe limit.',
      [
        action(
          'raise_timeout',
          'Raise the timeout only for trusted inputs, or reduce output size and duration.',
        ),
      ],
    ),
  },
  PDF_ENCRYPTED: {
    httpStatus: 422,
    category: 'processing',
    retryable: false,
    message: 'The PDF is encrypted and cannot be read.',
    resolution: resolution(
      'docs/errors/PDF_ENCRYPTED.md',
      'Encrypted PDFs are rejected. Filevora does not ask a model to guess the text.',
      [
        action(
          'supply_unlocked',
          'Upload a PDF that does not require a password.',
        ),
      ],
    ),
  },
  OCR_NOT_CONFIGURED: {
    httpStatus: 422,
    category: 'processing',
    retryable: false,
    message: 'The PDF has no extractable text and OCR is not configured.',
    resolution: resolution(
      'docs/errors/OCR_NOT_CONFIGURED.md',
      'No text layer was found. Filevora will not invent text. OCR is an optional adapter and is not bundled.',
      [
        action(
          'configure_ocr',
          'Configure an OCR adapter, or accept the no-text result.',
        ),
      ],
    ),
  },
  SCHEMA_VALIDATION_FAILED: {
    httpStatus: 422,
    category: 'processing',
    retryable: false,
    message: 'The tabular file failed schema validation.',
    resolution: resolution(
      'docs/errors/SCHEMA_VALIDATION_FAILED.md',
      'One or more rows or the header did not match the requested schema. See the row error artifact.',
      [
        action(
          'fix_rows',
          'Correct the source rows or relax the schema. Invalid values are not coerced silently when the policy says collect or fail.',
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
  MALWARE_DETECTED: {
    httpStatus: 422,
    category: 'upload',
    retryable: false,
    message: 'The file was rejected by the malware scanner.',
    resolution: resolution(
      'docs/errors/MALWARE_DETECTED.md',
      'The scanner marked the original as infected after it was stored and before encoding. The original was quarantined and no variants were published.',
      [
        action(
          'discard',
          'Do not retry this file. Upload a clean copy if the detection was a false positive.',
        ),
      ],
    ),
  },
  MALWARE_SCAN_FAILED: {
    httpStatus: 503,
    category: 'upload',
    retryable: true,
    message: 'The malware scan did not finish.',
    resolution: resolution(
      'docs/errors/MALWARE_SCAN_FAILED.md',
      'A scanner is configured, but it was unreachable or returned an unusable result. The original was quarantined and encoding did not start.',
      [
        action(
          'check_scanner',
          'Check FILEVORA_CLAMAV_HOST and FILEVORA_CLAMAV_PORT, then upload again.',
        ),
      ],
    ),
  },
  TRANSFORM_REJECTED: {
    httpStatus: 400,
    category: 'processing',
    retryable: false,
    message: 'The asset transform was rejected.',
    resolution: resolution(
      'docs/errors/TRANSFORM_REJECTED.md',
      'The config does not match the sniffed media type, a preset name is unknown, or a crop, trim, or page list is outside the file. context.field is the offending key, context.reason says why, context.detectedType is the sniffed type, context.validOperations lists operations, and context.validPresets lists preset names when the failure is about a preset.',
      [
        action(
          'match_type',
          'Use only the operations listed in validOperations for the detected type.',
        ),
      ],
    ),
  },
  INVALID_RECIPE: {
    httpStatus: 400,
    category: 'processing',
    retryable: false,
    message: 'The processing recipe is not allowed.',
    resolution: resolution(
      'docs/errors/INVALID_RECIPE.md',
      'Transforms must use an allowlisted kind. Arbitrary FFmpeg arguments and shell fragments are rejected.',
      [
        action(
          'use_recipe',
          'Use a named preset or a typed transform from the recipe reference.',
        ),
      ],
    ),
  },
  PROCESSOR_UNAVAILABLE: {
    httpStatus: 501,
    category: 'processing',
    retryable: false,
    message: 'The processor dependency is not installed.',
    resolution: resolution(
      'docs/errors/PROCESSOR_UNAVAILABLE.md',
      'An optional processor such as sharp could not be loaded. Core upload still works without it.',
      [
        action(
          'install_processor',
          'Install the optional dependency named in the error context.',
        ),
      ],
      doctor,
    ),
  },
  JOB_VERSION_UNSUPPORTED: {
    httpStatus: 409,
    category: 'processing',
    retryable: false,
    message: 'The worker cannot run this job schema version.',
    resolution: resolution(
      'docs/errors/JOB_VERSION_UNSUPPORTED.md',
      'The job was written by a newer Filevora schema than this worker.',
      [
        action(
          'upgrade_worker',
          'Deploy a worker with the same or newer Filevora version, then retry the job.',
        ),
      ],
    ),
  },
  IDEMPOTENCY_CONFLICT: {
    httpStatus: 409,
    category: 'upload',
    retryable: false,
    message: 'The idempotency key was already used for a different request.',
    resolution: resolution(
      'docs/errors/IDEMPOTENCY_CONFLICT.md',
      'Repeat the original request body or choose a new idempotency key.',
      [
        action(
          'reuse_or_new',
          'Retry the same payload to receive the original session, or send a new key.',
        ),
      ],
    ),
  },
  CANCELLED: {
    httpStatus: 409,
    category: 'processing',
    retryable: false,
    message: 'The job was cancelled.',
    resolution: resolution(
      'docs/errors/CANCELLED.md',
      'A cancel request stopped the job. Partial outputs were not published.',
      [
        action(
          'enqueue_again',
          'Enqueue a new processing job if the variant is still needed.',
        ),
      ],
    ),
  },
  REMOTE_URL_SCHEME: {
    httpStatus: 400,
    category: 'upload',
    retryable: false,
    message: 'The remote URL must be http or https.',
    resolution: resolution(
      'docs/errors/REMOTE_URL_SCHEME.md',
      'Only http and https are accepted. file, ftp, and other schemes are rejected.',
      [action('use_http', 'Pass an http or https URL with no other scheme.')],
    ),
  },
  REMOTE_URL_CREDENTIALS: {
    httpStatus: 400,
    category: 'upload',
    retryable: false,
    message: 'The remote URL must not include credentials.',
    resolution: resolution(
      'docs/errors/REMOTE_URL_CREDENTIALS.md',
      'A username or password in the URL is rejected so it is not sent or logged.',
      [
        action(
          'strip_userinfo',
          'Remove the username and password from the URL.',
        ),
      ],
    ),
  },
  REMOTE_URL_PORT: {
    httpStatus: 400,
    category: 'upload',
    retryable: false,
    message: 'The remote URL port is not allowed.',
    resolution: resolution(
      'docs/errors/REMOTE_URL_PORT.md',
      'The default allowed ports are 80 and 443. Add the port to FILEVORA_REMOTE_ALLOWED_PORTS when a local server uses another port.',
      [
        action(
          'allow_port',
          'Set FILEVORA_REMOTE_ALLOWED_PORTS to include this port.',
          'FILEVORA_REMOTE_ALLOWED_PORTS=80,443',
        ),
      ],
    ),
  },
  REMOTE_URL_HOST: {
    httpStatus: 400,
    category: 'upload',
    retryable: false,
    message: 'The remote host is not allowed.',
    resolution: resolution(
      'docs/errors/REMOTE_URL_HOST.md',
      'FILEVORA_REMOTE_HOST_DENY always rejects a host. FILEVORA_REMOTE_HOST_ALLOW, when set, rejects every host that is not listed.',
      [action('adjust_hosts', 'Change the host allowlist or denylist.')],
    ),
  },
  REMOTE_URL_BLOCKED: {
    httpStatus: 400,
    category: 'upload',
    retryable: false,
    message: 'The remote address is blocked.',
    resolution: resolution(
      'docs/errors/REMOTE_URL_BLOCKED.md',
      'Loopback, private, link-local, multicast, cloud metadata, reserved, benchmarking, and documentation addresses are blocked, as are IPv6 transition addresses (IPv4-mapped, IPv4-compatible, NAT64, 6to4, Teredo) that embed one of them or are not routable. DNS answers are checked, and the connection uses a checked address. FILEVORA_REMOTE_ALLOW_PRIVATE=true allows private addresses on the URL you pass, not on a redirect; reserved and metadata addresses stay blocked.',
      [
        action(
          'public_host',
          'Use a public http or https URL. For a local server, set FILEVORA_REMOTE_ALLOW_PRIVATE=true.',
          'FILEVORA_REMOTE_ALLOW_PRIVATE=true',
        ),
      ],
    ),
  },
  REMOTE_URL_REDIRECT: {
    httpStatus: 400,
    category: 'upload',
    retryable: false,
    message: 'The remote redirect was rejected.',
    resolution: resolution(
      'docs/errors/REMOTE_URL_REDIRECT.md',
      'Each redirect is checked with the same rules. A redirect to a private address is rejected even when private addresses are allowed on the original URL. The hop limit is FILEVORA_REMOTE_MAX_REDIRECTS.',
      [
        action(
          'direct_url',
          'Pass the final public URL, or raise FILEVORA_REMOTE_MAX_REDIRECTS.',
        ),
      ],
    ),
  },
  REMOTE_URL_TIMEOUT: {
    httpStatus: 504,
    category: 'upload',
    retryable: true,
    message: 'The remote download timed out.',
    resolution: resolution(
      'docs/errors/REMOTE_URL_TIMEOUT.md',
      'The connect timeout is FILEVORA_REMOTE_CONNECT_TIMEOUT_MS. The whole download, including redirects, stops at FILEVORA_REMOTE_TIMEOUT_MS.',
      [
        action(
          'raise_timeout',
          'Raise the timeout or retry when the host is slow.',
          'FILEVORA_REMOTE_TIMEOUT_MS=120000',
        ),
      ],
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
  DELIVERY_MALFORMED: {
    httpStatus: 403,
    category: 'auth',
    retryable: false,
    message: 'The delivery token is malformed.',
    resolution: resolution(
      'docs/errors/DELIVERY_MALFORMED.md',
      'The token is not a base64 payload plus an HMAC. It was truncated or was not produced by signUrl.',
      [
        action(
          'sign_again',
          'Call signUrl again and use the returned URL unchanged.',
        ),
      ],
    ),
  },
  DELIVERY_BAD_SIGNATURE: {
    httpStatus: 403,
    category: 'auth',
    retryable: false,
    message: 'The delivery signature is invalid.',
    resolution: resolution(
      'docs/errors/DELIVERY_BAD_SIGNATURE.md',
      'The HMAC does not match any configured signing key. The URL was edited, or it was signed by a key that has been removed.',
      [
        action(
          'check_keys',
          'Keep the previous key in FILEVORA_SIGNING_SECRET while tokens signed with it are still valid.',
        ),
      ],
    ),
  },
  DELIVERY_EXPIRED: {
    httpStatus: 403,
    category: 'auth',
    retryable: false,
    message: 'The delivery URL has expired.',
    resolution: resolution(
      'docs/errors/DELIVERY_EXPIRED.md',
      'exp is in the past. Delivery URLs are short-lived. Request a new one.',
      [action('renew', 'Call signUrl or GET the versions route again.')],
    ),
  },
  DELIVERY_REVOKED: {
    httpStatus: 403,
    category: 'auth',
    retryable: false,
    message: 'The delivery URL was revoked.',
    resolution: resolution(
      'docs/errors/DELIVERY_REVOKED.md',
      'The per-asset url salt changed after this token was signed. Older URLs no longer match.',
      [
        action(
          'sign_again',
          'Issue a new URL. Rotate the salt only when existing links should die.',
        ),
      ],
    ),
  },
  DELIVERY_IP_DENIED: {
    httpStatus: 403,
    category: 'auth',
    retryable: false,
    message: 'The delivery URL is bound to a different IP.',
    resolution: resolution(
      'docs/errors/DELIVERY_IP_DENIED.md',
      'The token contains an ip claim and the request IP does not match it.',
      [
        action(
          'resign',
          'Sign again without ip, or from the client that will fetch the URL.',
        ),
      ],
    ),
  },
  DELIVERY_PRIVATE: {
    httpStatus: 403,
    category: 'auth',
    retryable: false,
    message: 'This asset is private.',
    resolution: resolution(
      'docs/errors/DELIVERY_PRIVATE.md',
      'The plain /public URL is only for visibility public. A missing asset card is private.',
      [
        action(
          'use_signed',
          'Fetch a signed /content URL, or set visibility to public when that is intended.',
        ),
      ],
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
  DESCRIPTION_FAILED: {
    httpStatus: 502,
    category: 'processing',
    retryable: false,
    message:
      'The description failed. The asset itself is stored and processed normally.',
    resolution: resolution(
      'docs/errors/DESCRIPTION_FAILED.md',
      'This code appears as description.errorCode in progress snapshots and description.failed webhooks. It never replaces the processing state. description.error stores this catalog message, never the provider reply.',
      [
        action(
          'retry_description',
          'POST /files/:fileId/describe runs the description again. Check FILEVORA_GEMINI_API_KEY and the provider quota first.',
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
  EMBEDDING_UNAVAILABLE: {
    httpStatus: 503,
    category: 'processing',
    retryable: true,
    message:
      'The Gemini embedding call failed. Retry 429, 5xx, and timeouts with backoff; a 400 to 403 is a key, billing, or permission problem and is not retryable.',
    resolution: resolution(
      'docs/errors/EMBEDDING_UNAVAILABLE.md',
      "Search turns the query, and indexing turns a description with its file rendition, into a vector with the Gemini embedding model. The call timed out, was rate limited after retries, returned a 5xx or an unusable vector (retryable), or Google rejected it with 400, 401, 402, or 403 (retryable: false). context.geminiHttpStatus, geminiStatus, geminiMessage, and geminiReason carry Google's answer.",
      [
        action(
          'retry_semantic_search',
          'For 429, 5xx, a timeout, or a bad vector: retry the search after a short delay. If it keeps failing, check the Gemini quota.',
        ),
        action(
          'fix_gemini_key',
          'For 400 (usually reason API_KEY_INVALID) or 401: set a valid FILEVORA_GEMINI_API_KEY. If geminiMessage names a field instead, check FILEVORA_EMBEDDING_MODEL and FILEVORA_EMBEDDING_DIMENSIONS.',
        ),
        action(
          'enable_gemini_billing',
          'For 402: enable billing or add credit for the Google project that owns the key.',
        ),
        action(
          'enable_gemini_api',
          'For 403: enable the Generative Language API for the key project, lift any key restriction that blocks it, and check FILEVORA_EMBEDDING_MODEL.',
        ),
      ],
      doctor,
    ),
  },
  DELIVERY_NOT_FOUND: {
    httpStatus: 403,
    category: 'auth',
    retryable: false,
    message: 'The delivery target was not found.',
    resolution: resolution(
      'docs/errors/DELIVERY_NOT_FOUND.md',
      'The asset or version in the token does not exist or was deleted.',
      [
        action(
          'check_version',
          'Use _original or a version name returned by the versions route.',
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
  TRASH_INCOMPLETE_UPLOAD: {
    httpStatus: 409,
    category: 'upload',
    retryable: false,
    message: 'Only verified uploads can be moved to trash.',
    resolution: resolution(
      'docs/errors/TRASH_INCOMPLETE_UPLOAD.md',
      'Trash requires a completed, verified upload. Abort an in-progress upload with the upload abort API instead.',
      [
        action(
          'abort_or_finish',
          'Call POST /uploads/:uploadId/abort, or finish the upload and then trash the file.',
        ),
      ],
    ),
  },
  JOB_NOT_RETRYABLE: {
    httpStatus: 409,
    category: 'processing',
    retryable: false,
    message: 'This job cannot be retried.',
    resolution: resolution(
      'docs/errors/JOB_NOT_RETRYABLE.md',
      'Only failed, cancelled, or lost jobs can be retried. Refuse when the file is trashed or purged, the job is still active, or a newer job of the same kind already succeeded.',
      [
        action(
          'check_state',
          'List jobs for the file, restore it if trashed, or call reprocessFile when the preset or tooling changed.',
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
  WEBHOOK_DELIVERY_FAILED: {
    httpStatus: 502,
    category: 'processing',
    retryable: true,
    message: 'The webhook endpoint did not accept the delivery.',
    resolution: resolution(
      'docs/errors/WEBHOOK_DELIVERY_FAILED.md',
      'A webhook job could not POST to its target: the endpoint was unreachable, timed out, or answered with a non-2xx status. 5xx, 429, and network errors retry with backoff; other 4xx answers fail at once. The event itself is already in the event log.',
      [
        action(
          'fix_endpoint',
          'Make the endpoint answer 2xx, then retry the webhook job with retryJob, or replay the logged events with filevora events replay.',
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
  SMART_CROP_UNSUPPORTED: {
    httpStatus: 422,
    category: 'processing',
    retryable: false,
    message: 'Smart crop applies to images only. Nothing was saved.',
    resolution: resolution(
      'docs/errors/SMART_CROP_UNSUPPORTED.md',
      'The detected type is not an image. Video, audio, and other files have no focus point.',
      [
        action(
          'use_an_image',
          'Set focus on an image file. Other types are unchanged.',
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

for (const spec of Object.values(ERROR_CATALOG)) {
  if (!(ERROR_CATEGORIES as readonly string[]).includes(spec.category)) {
    throw new Error(`Unknown error category ${spec.category}`);
  }
}

export type ErrorCode = keyof typeof ERROR_CATALOG;

export const ERROR_CODES = Object.keys(ERROR_CATALOG) as ErrorCode[];
