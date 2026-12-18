import { action, resolution, type ErrorSpec } from './helpers.js';

export const uploadErrors = {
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
} as const satisfies Record<string, ErrorSpec>;
