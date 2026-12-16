import { redactSecrets } from '../redact.js';
import { listTypeOf } from '../server/list-query.js';
import type {
  FileRecord,
  FilevoraEvent,
  HlsInfo,
  UsageReport,
} from '../types/index.js';
import type {
  Placeholder,
  PlaceholderPaletteEntry,
  PlaceholderSource,
} from '../placeholders/types.js';
import type { SmartCropMetadata } from '../smart-crop/types.js';
import { UNTRUSTED_NOTE } from './catalog.js';

/**
 * Allowlisted MCP result projections (ADR 0038, D10). File names, MIME types,
 * tags, attrs, descriptions, job error messages, and event payload strings
 * are user-generated content that reaches a model: they are copied field by
 * field (never a spread of a service record), stripped of control and
 * bidirectional-override characters, and capped (`truncated: true` when a cap
 * cut something). `metadata`, text bodies, `info`, URLs, and storage keys are
 * never copied. The text block of a result is `summaryText`: a fixed
 * template that never contains user content.
 */

export const MCP_CAPS = {
  name: 256,
  mime: 255,
  attrKey: 128,
  attrValue: 1024,
  tag: 128,
  tagCategory: 64,
  shortDescription: 1024,
  longDescription: 4096,
  arrayItems: 100,
  eventString: 512,
  identifier: 256,
} as const;

/** Nesting depth kept in an event payload (the payload object is depth 1). */
const EVENT_PAYLOAD_DEPTH = 4;

export interface McpFileSummary {
  id: string;
  name: string;
  mimeType: string;
  bytes: number;
  visibility: 'private' | 'public';
  kind: 'image' | 'video' | 'audio' | 'document' | 'text' | 'other';
  uploadState: string;
  processingState: string;
  preset: string | null;
  tags: Array<{ tag: string; category: string }>;
  attrs: Record<string, string>;
  favorited: boolean;
  libraryHidden: boolean;
  isText: boolean;
  createdAt: string;
  updatedAt: string;
  trashedAt: string | null;
  purgeAfter: string | null;
  /** True when any user string or list above was capped. */
  truncated: boolean;
  /**
   * Dominant color and layout dimensions when computed. Hash fields
   * (thumbhash/blurhash) are never copied into MCP projections.
   */
  placeholder?: McpPlaceholderPreview | null;
}

/** Safe subset of `Placeholder` for MCP (`get_file` / `list_files`). */
export interface McpPlaceholderPreview {
  width: number;
  height: number;
  aspectRatio: number;
  source: PlaceholderSource;
  dominantColor?: string;
  isDark?: boolean;
  textColor?: string;
  palette?: PlaceholderPaletteEntry[];
}

export interface McpFileDetail extends McpFileSummary {
  checksum: string | null;
  ownerId: string;
  description: {
    status: 'pending' | 'done' | 'failed' | null;
    short: string | null;
    long: string | null;
    describedAt: string | null;
  } | null;
  versions: Array<{
    name: string;
    mimeType: string;
    bytes: number;
    width?: number;
    height?: number;
    durationMs?: number;
    status: 'ready' | 'failed';
    crop?: SmartCropMetadata;
  }>;
  focus?: {
    x: number;
    y: number;
    source: SmartCropMetadata['focus']['source'];
  };
  /** UTF-8 length of the body of a text file (the body itself is never returned here). */
  textBytes: number | null;
}

// C0 (except tab and newline when `multiline`), DEL and C1, and the Unicode
// bidirectional embedding/override/isolate controls (text spoofing).
/* eslint-disable no-control-regex -- these patterns match control characters on purpose */
const CONTROL = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;
const CONTROL_MULTILINE =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;
/* eslint-enable no-control-regex */

/**
 * `value` without control characters, cut to at most `max` code points (a
 * surrogate pair is never split). `truncated` is true when the cap cut it.
 */
export function capString(
  value: string,
  max: number,
  options: { multiline?: boolean } = {},
): { value: string; truncated: boolean } {
  const clean = value.replace(
    options.multiline ? CONTROL_MULTILINE : CONTROL,
    '',
  );
  // UTF-16 length bounds the code point count from above.
  if (clean.length <= max) return { value: clean, truncated: false };
  let points = 0;
  let index = 0;
  while (index < clean.length && points < max) {
    const code = clean.charCodeAt(index);
    index +=
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < clean.length &&
      (clean.charCodeAt(index + 1) & 0xfc00) === 0xdc00
        ? 2
        : 1;
    points += 1;
  }
  return index < clean.length
    ? { value: clean.slice(0, index), truncated: true }
    : { value: clean, truncated: false };
}

/** Collects `truncated` across the capped fields of one projection. */
class Capper {
  truncated = false;
  text(value: string, max: number, multiline = false): string {
    const capped = capString(value, max, { multiline });
    if (capped.truncated) this.truncated = true;
    return capped.value;
  }
  /** Service-generated text: `scrubInternalText`, then the cap. */
  internal(value: string, max: number): string {
    return this.text(scrubInternalText(value), max);
  }
  nullable(value: string | null | undefined, max: number): string | null {
    return typeof value === 'string' ? this.text(value, max) : null;
  }
  list<T>(items: readonly T[]): readonly T[] {
    if (items.length <= MCP_CAPS.arrayItems) return items;
    this.truncated = true;
    return items.slice(0, MCP_CAPS.arrayItems);
  }
}

export function projectPlaceholder(
  value: Placeholder | null | undefined,
): McpPlaceholderPreview | null {
  if (!value) return null;
  const preview: McpPlaceholderPreview = {
    width: value.width,
    height: value.height,
    aspectRatio: value.aspectRatio,
    source: value.source,
  };
  if (value.dominantColor) preview.dominantColor = value.dominantColor;
  if (value.isDark !== undefined) preview.isDark = value.isDark;
  if (value.textColor) preview.textColor = value.textColor;
  if (value.palette?.length) preview.palette = value.palette.slice(0, 5);
  return preview;
}

function summaryOf(record: FileRecord, cap: Capper): McpFileSummary {
  const attrs: Record<string, string> = {};
  for (const [key, value] of cap.list(Object.entries(record.attrs ?? {}))) {
    if (typeof value !== 'string' || key === '__proto__') continue;
    attrs[cap.text(key, MCP_CAPS.attrKey)] = cap.text(
      value,
      MCP_CAPS.attrValue,
    );
  }
  return {
    id: record.id,
    name: cap.text(record.originalName ?? '', MCP_CAPS.name),
    mimeType: cap.text(
      record.detectedMime ?? record.declaredMime ?? '',
      MCP_CAPS.mime,
    ),
    bytes: record.bytes,
    visibility: record.visibility === 'public' ? 'public' : 'private',
    kind: listTypeOf({
      detectedMime: record.detectedMime ?? null,
      declaredMime: record.declaredMime ?? '',
      textContent: record.textContent ?? null,
    }),
    uploadState: record.uploadState,
    processingState: record.processingState,
    preset: cap.nullable(record.preset, MCP_CAPS.tag),
    tags: cap.list(record.tags ?? []).map((item) => ({
      tag: cap.text(item.tag, MCP_CAPS.tag),
      category: cap.text(item.category, MCP_CAPS.tagCategory),
    })),
    attrs,
    favorited: record.favorited === true,
    libraryHidden: record.libraryHidden === true,
    isText: record.textContent !== null && record.textContent !== undefined,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    trashedAt: record.trashedAt ?? null,
    purgeAfter: record.purgeAfter ?? null,
    truncated: false,
    placeholder: projectPlaceholder(record.placeholder),
  };
}

/** The list/search shape of a file: metadata only, user strings capped. */
export function projectFileSummary(record: FileRecord): McpFileSummary {
  const cap = new Capper();
  const summary = summaryOf(record, cap);
  summary.truncated = cap.truncated;
  return summary;
}

/** The `get_file` shape: the summary plus checksum, owner, description, versions (no URLs). */
export function projectFileDetail(record: FileRecord): McpFileDetail {
  const cap = new Capper();
  const summary = summaryOf(record, cap);
  const description = record.description
    ? {
        status: record.description.status ?? null,
        short: record.description.short
          ? cap.text(record.description.short, MCP_CAPS.shortDescription, true)
          : null,
        long: record.description.long
          ? cap.text(record.description.long, MCP_CAPS.longDescription, true)
          : null,
        describedAt: record.description.describedAt ?? null,
      }
    : null;
  const detail: McpFileDetail = {
    ...summary,
    checksum: record.checksum ?? null,
    ownerId: cap.text(record.ownerId ?? '', MCP_CAPS.identifier),
    description,
    versions: cap.list(record.variants ?? []).map((variant) => ({
      name: cap.text(variant.name, MCP_CAPS.tag),
      mimeType: cap.text(variant.mimeType, MCP_CAPS.mime),
      bytes: variant.bytes,
      ...(variant.width ? { width: variant.width } : {}),
      ...(variant.height ? { height: variant.height } : {}),
      ...(variant.durationMs ? { durationMs: variant.durationMs } : {}),
      status: variant.status === 'ready' ? 'ready' : 'failed',
      ...(variant.crop ? { crop: variant.crop } : {}),
    })),
    ...(record.focus ? { focus: record.focus } : {}),
    textBytes:
      typeof record.textContent === 'string'
        ? Buffer.byteLength(record.textContent, 'utf8')
        : null,
  };
  detail.truncated = cap.truncated;
  return detail;
}

/**
 * Keys never copied from an event payload, compared case-insensitively with
 * `_`/`-` removed (`URL`, `signed_url`, `downloadUrl`, `accessToken`,
 * `objectKey`, `X-Amz-Signature`, ...). The outbox strips `url`/`secret`
 * too; this list is the MCP allowlist's second line.
 */
const DROPPED_PAYLOAD_KEY =
  /^filevora|(?:url|uri|href|link|secret|token|password|passwd|signature|credentials?|authorization|cookie|key)$/;

function droppedPayloadKey(key: string): boolean {
  return DROPPED_PAYLOAD_KEY.test(key.toLowerCase().replace(/[_-]/g, ''));
}

// Any `scheme://...` (presigned S3/CDN links, webhook targets, s3:// keys).
const URL_IN_TEXT = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>]+/g;
// A Filevora object key `{tenantHash}/{fileId}_{version}.{ext}` (or any path
// under a 32-hex tenant prefix).
const STORAGE_KEY_IN_TEXT = /\b[0-9a-f]{32}\/[^\s"'<>]+/g;
// Presigned query parameters quoted without their URL.
const SIGNED_QUERY_IN_TEXT = /\bX-Amz-[A-Za-z-]+=[^\s&"'<>]+/g;

/**
 * Service-generated text that may quote internals (an error message of a job
 * or a `job.failed` event, other event payload strings): credential-shaped
 * substrings, URLs, storage keys, and presigned parameters are replaced
 * (before any cap, so a cut never leaves a partial secret).
 */
export function scrubInternalText(value: string): string {
  return redactSecrets(value)
    .replace(URL_IN_TEXT, '[url removed]')
    .replace(STORAGE_KEY_IN_TEXT, '[storage key removed]')
    .replace(SIGNED_QUERY_IN_TEXT, '[redacted]');
}

function payloadValue(value: unknown, depth: number, cap: Capper): unknown {
  if (typeof value === 'string')
    return cap.internal(value, MCP_CAPS.eventString);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean' || value === null) return value;
  if (typeof value !== 'object') return null;
  if (depth >= EVENT_PAYLOAD_DEPTH) {
    cap.truncated = true;
    return null;
  }
  if (Array.isArray(value)) {
    return cap.list(value).map((item) => payloadValue(item, depth + 1, cap));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of cap.list(Object.entries(value))) {
    // `__proto__` (an own key after JSON.parse) would set the prototype.
    if (key === '__proto__' || droppedPayloadKey(key)) continue;
    out[cap.internal(key, MCP_CAPS.attrKey)] = payloadValue(
      item,
      depth + 1,
      cap,
    );
  }
  return out;
}

/** An event-log entry with its payload capped (strings, depth, list sizes). */
export function projectEvent(event: FilevoraEvent): Record<string, unknown> {
  const cap = new Capper();
  const payload =
    event.payload && typeof event.payload === 'object'
      ? payloadValue(event.payload, 0, cap)
      : {};
  return {
    id: event.id,
    tenantId: event.tenantId,
    fileId: event.fileId ?? null,
    type: cap.text(event.type, MCP_CAPS.tag),
    schemaVersion: event.schemaVersion,
    payload: Array.isArray(payload) ? {} : payload,
    actor: cap.text(event.actor ?? '', MCP_CAPS.identifier),
    createdAt: event.createdAt,
    truncated: cap.truncated,
  };
}

const JOB_KEYS = [
  'id',
  'fileId',
  'tenantId',
  'type',
  'state',
  'attempts',
  'maxAttempts',
  'errorCode',
  'errorMessage',
  'retryOf',
  'requestedBy',
  'queuedAt',
  'startedAt',
  'finishedAt',
  'updatedAt',
  'createdAt',
  'runAfter',
  'schemaVersion',
] as const;

/**
 * A job summary: the allowlisted scalar fields only (never `result`,
 * payloads, or URLs). The error message (already `redactString`ed by the job
 * store) also loses URLs, storage keys, and presigned parameters, and is
 * capped like an event string.
 */
export function projectJob(job: object): Record<string, unknown> {
  const cap = new Capper();
  const source = job as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of JOB_KEYS) {
    if (!Object.hasOwn(source, key)) continue;
    const value = source[key];
    if (typeof value === 'string')
      out[key] =
        key === 'errorMessage'
          ? cap.internal(value, MCP_CAPS.eventString)
          : cap.text(value, MCP_CAPS.eventString);
    else if (
      value === null ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    )
      out[key] = value;
  }
  out.truncated = cap.truncated;
  return out;
}

const USAGE_KEYS = [
  'schemaVersion',
  'tenantId',
  'ownerId',
  'generatedAt',
  'cached',
  'quota',
  'owner',
  'files',
  'byType',
  'storage',
  'trash',
] as const;

/** The usage report, top-level keys allowlisted (counts and byte totals only). */
export function projectUsage(report: UsageReport): Record<string, unknown> {
  const source = report as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of USAGE_KEYS) {
    if (Object.hasOwn(source, key)) out[key] = source[key];
  }
  return out;
}

/** HLS package metadata, allowlisted (never URLs or storage keys). */
export function projectHlsInfo(info: HlsInfo): Record<string, unknown> {
  const cap = new Capper();
  return {
    fileId: info.fileId,
    packageId: info.packageId,
    segmentSeconds: info.segmentSeconds,
    segmentFormat: info.segmentFormat,
    audio: info.audio,
    renditions: cap.list(info.renditions ?? []).map((item) => ({
      name: cap.text(item.name, MCP_CAPS.tag),
      width: item.width,
      height: item.height,
      bitrate: item.bitrate,
      ...(item.codecs !== undefined
        ? { codecs: cap.text(item.codecs, MCP_CAPS.tag) }
        : {}),
    })),
    bytes: info.bytes,
    segmentCount: info.segmentCount,
    durationMs: info.durationMs,
    createdAt: info.createdAt,
  };
}

export type McpSummaryKind =
  | 'files'
  | 'file'
  | 'duplicates'
  | 'jobs'
  | 'job'
  | 'events'
  | 'usage'
  | 'search'
  | 'hls';

const NOUN: Record<McpSummaryKind, [string, string]> = {
  files: ['file', 'files'],
  file: ['file', 'files'],
  duplicates: ['duplicate file', 'duplicate files'],
  search: ['matching file', 'matching files'],
  jobs: ['job', 'jobs'],
  job: ['job', 'jobs'],
  events: ['event', 'events'],
  usage: ['usage report', 'usage reports'],
  hls: ['HLS package description', 'HLS package descriptions'],
};

/** Kinds whose results carry user-generated content. */
const UNTRUSTED_KINDS = new Set<McpSummaryKind>([
  'files',
  'file',
  'duplicates',
  'search',
  'jobs',
  'job',
  'events',
]);

/**
 * The text block of a successful read result: a fixed template filled with
 * a count only, never a user string, so file names and other user content
 * cannot reach the model as instruction-like text.
 */
export function summaryText(
  kind: McpSummaryKind,
  count = 1,
  more = false,
): string {
  const n = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
  const [one, many] = NOUN[kind];
  const listed =
    kind === 'file' || kind === 'job' || kind === 'usage' || kind === 'hls'
      ? `Returned ${n} ${n === 1 ? one : many}.`
      : `${kind === 'search' ? 'Found' : 'Listed'} ${n} ${n === 1 ? one : many}.`;
  const next = more
    ? kind === 'events'
      ? ' More are available: call again with after = structuredContent.nextCursor.'
      : ' More are available: call again with cursor = structuredContent.nextCursor.'
    : '';
  const note = UNTRUSTED_KINDS.has(kind) ? ` ${UNTRUSTED_NOTE}` : '';
  return `${listed}${next} The results are in structuredContent.${note}`;
}

/** The write tools with a fixed result sentence (`writeSummaryText`). */
export type McpWriteKind =
  | 'create_text_file'
  | 'set_tags'
  | 'set_attrs'
  | 'set_visibility'
  | 'set_focus'
  | 'trash_file'
  | 'restore_file'
  | 'retry_job'
  | 'describe_file'
  | 'upload_local_file';

const WRITE_SENTENCE: Record<McpWriteKind, string> = {
  create_text_file: 'Created 1 text file.',
  set_tags: 'Updated the tags of 1 file.',
  set_attrs: 'Updated the attrs of 1 file.',
  set_visibility: 'Set the visibility of 1 file.',
  set_focus: 'Updated the focus point of 1 file.',
  trash_file: 'Moved 1 file to trash.',
  restore_file: 'Restored 1 file from trash.',
  retry_job: 'Queued 1 retry job.',
  describe_file: 'Ran the description of 1 file.',
  upload_local_file: 'Uploaded 1 file from the upload root.',
};

/**
 * The text block of a successful write result: one fixed sentence per tool,
 * never a user string (D10). The file or job is in `structuredContent`.
 */
export function writeSummaryText(kind: McpWriteKind): string {
  return `${WRITE_SENTENCE[kind]} Details are in structuredContent. ${UNTRUSTED_NOTE}`;
}

/** Outcome of `import_from_url` / `reprocess_file` (`state` in their results). */
export type McpLongState =
  'queued' | 'ready' | 'partially_ready' | 'failed' | 'timeout';

const LONG_SENTENCE: Record<
  'import_from_url' | 'reprocess_file',
  Record<McpLongState, string>
> = {
  import_from_url: {
    queued: 'Queued 1 import from a URL; it continues in the background.',
    ready: 'Imported 1 file from a URL.',
    partially_ready:
      'Imported 1 file from a URL; some versions failed (reprocess_file re-runs them).',
    failed: 'The import from a URL failed; errorCode says why.',
    timeout:
      'The import from a URL is still running after waitSeconds; it continues in the background.',
  },
  reprocess_file: {
    queued: 'Queued the reprocessing of 1 file.',
    ready: 'Reprocessed 1 file.',
    partially_ready: 'Reprocessed 1 file; some versions still failed.',
    failed: 'The reprocessing of 1 file failed; errorCode says why.',
    timeout:
      'The reprocessing is still running after waitSeconds; it continues in the background.',
  },
};

/**
 * The text block of a long operation: a fixed sentence per tool and outcome,
 * never a user string or a URL (D10).
 */
export function longSummaryText(
  kind: 'import_from_url' | 'reprocess_file',
  state: McpLongState,
): string {
  return `${LONG_SENTENCE[kind][state]} Details are in structuredContent. ${UNTRUSTED_NOTE}`;
}

/**
 * The text block of a delivery tool. The link itself is server-minted (base
 * URL from the server configuration, server-generated id, a validated
 * version name), so it is repeated here for clients that only show text.
 */
export function deliverySummaryText(
  url: string,
  expiresAt: string | null,
): string {
  const until =
    expiresAt === null
      ? 'It does not expire (public file).'
      : `It works until ${expiresAt}.`;
  return `Minted 1 bearer link: anyone holding it can fetch the file. ${until} Share it only where the user asked. ${url}`;
}
