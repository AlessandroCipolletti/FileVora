import { action, resolution, doctor, type ErrorSpec } from './helpers.js';

export const processingErrors = {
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
} as const satisfies Record<string, ErrorSpec>;
