import type {
  FileRecord,
  FileVariant,
  TrashReason,
  UploadPartRecord,
} from '../types/index.js';
import type {
  FileRow,
  OpenedContent,
  PartRow,
  UploadProbe,
} from './service-model.js';
import type { Sql } from '../metadata/sqlite.js';
import type { WebhookRequest } from '../webhooks/target.js';
import { fail, isFileSdkError } from '../errors/error.js';
import { fileKindOf } from '../telemetry/attributes.js';
import { hasFocusJsonColumn } from '../metadata/focus-column.js';
import { isPlaylist } from '../hls/delivery.js';
import { metadataObject, publicAttrs } from '../mime.js';
import { readHlsMetadata } from '../hls/metadata.js';
import {
  readManualFocus,
  readVersionCrop,
  readVersionCropErrorCode,
} from '../smart-crop/metadata.js';
import { readProcessingProgress } from '../queue/processing-queue.js';
import {
  type AttrInput,
  metricErrorCode,
  type Telemetry,
} from '../telemetry/index.js';
import { versionMetadataSelect } from '../metadata/version-columns.js';

/** HLS segment or init file with `segmentSpans` off: served without spans (D14). */
export function quietSegment(tel: Telemetry, subPath: unknown): boolean {
  return (
    !tel.settings.segmentSpans &&
    !(typeof subPath === 'string' && isPlaylist(subPath))
  );
}

/** Serve-span numbers: the response `Content-Length`, never headers or names. */
export function servedBytes(
  opened: OpenedContent,
  range: { start: number; end?: number } | undefined,
): AttrInput {
  return {
    'filevora.delivery.range': Boolean(range),
    'filevora.bytes': range ? opened.end - opened.start + 1 : opened.total,
  };
}

/**
 * The database opens on the first call, not when `createFiles` validates
 * configuration. Object bytes are in S3. Jobs wait on Redis for the worker.
 */
export async function sharedDownloadProgress(
  fileId: string,
): Promise<{ received: number; total: number | null } | undefined> {
  const progress = await readProcessingProgress(fileId);
  if (progress.received === null && progress.ratio === null) return undefined;
  return {
    received: progress.received ?? 0,
    total: progress.total,
  };
}

export function readJobFailure(reason: string | undefined): {
  code: string | null;
  message: string | null;
} {
  if (!reason) return { code: null, message: null };
  const match = /^([A-Z0-9_]+): ([\s\S]*)$/.exec(reason);
  if (!match?.[1]) return { code: 'FFMPEG_FAILED', message: reason };
  return { code: match[1], message: match[2] ?? reason };
}

/** Telemetry file kind of a MIME value that may still be unvalidated input. */
export function telemetryKind(mime: unknown) {
  return typeof mime === 'string' ? fileKindOf(mime) : undefined;
}

/** Telemetry upload mode of an upload session transport. */
export function sessionUploadMode(transport: string): 'chunked' | 'direct' {
  return transport.startsWith('s3-') ? 'direct' : 'chunked';
}

/**
 * `filevora.upload.count`, `.size` (success only), and `.duration` for one
 * upload completion (ADR 0037 D17). Never ids: only mode, outcome, code, kind.
 */
export function recordUpload(
  tel: Telemetry,
  probe: UploadProbe,
  tenantId: string | undefined,
  result:
    { bytes: number; mime: string | null | undefined } | { error: unknown },
): void {
  const mode = probe.mode;
  if (!mode || probe.skip || !tel.metering) return;
  const failed = 'error' in result;
  const outcome = failed ? 'failed' : 'succeeded';
  tel.count('filevora.upload.count', 1, {
    'filevora.upload.mode': mode,
    'filevora.outcome': outcome,
    'filevora.error.code': failed ? metricErrorCode(result.error) : undefined,
    'filevora.tenant.id': tenantId,
  });
  if (!failed) {
    tel.record('filevora.upload.size', result.bytes, {
      'filevora.upload.mode': mode,
      'filevora.file.kind': fileKindOf(result.mime),
      'filevora.tenant.id': tenantId,
    });
  }
  if (probe.startedAt !== undefined && Number.isFinite(probe.startedAt)) {
    tel.record(
      'filevora.upload.duration',
      Math.max(0, Date.now() - probe.startedAt) / 1000,
      {
        'filevora.upload.mode': mode,
        'filevora.outcome': outcome,
        'filevora.tenant.id': tenantId,
      },
    );
  }
}

export function mapPart(row: PartRow): UploadPartRecord {
  return {
    partNumber: row.part_number,
    etag: row.etag,
    bytes: row.bytes,
    checksum: row.checksum,
    completedAt: row.completed_at,
  };
}

export async function loadVariants(
  sql: Sql,
  fileId: string,
): Promise<FileVariant[]> {
  const rows = await sql.all<{
    id: string;
    file_id: string;
    name: string;
    recipe_id: string;
    recipe_version: number;
    mime: string;
    bytes: number;
    width: number | null;
    height: number | null;
    duration_ms: number | null;
    checksum: string;
    status: string;
    created_at: string;
    metadata_json: string | null;
  }>(
    `SELECT id, file_id, name, recipe_id, recipe_version, mime, bytes, width, height, duration_ms, checksum, status, created_at, ${await versionMetadataSelect(sql)}
     FROM variants WHERE file_id = ? AND status IN ('ready', 'failed') ORDER BY name ASC`,
    [fileId],
  );
  return rows.map((row) => {
    const hls =
      row.name === 'hls' ? hlsVersionDetails(row.metadata_json) : null;
    const failed = row.status === 'failed';
    const crop = failed ? undefined : readVersionCrop(row.metadata_json);
    const errorCode = failed
      ? readVersionCropErrorCode(row.metadata_json)
      : undefined;
    return {
      id: row.id,
      fileId: row.file_id,
      name: row.name,
      recipeId: row.recipe_id,
      recipeVersion: row.recipe_version,
      mimeType: row.mime,
      bytes: row.bytes,
      ...(row.width ? { width: row.width } : {}),
      ...(row.height ? { height: row.height } : {}),
      ...(row.duration_ms ? { durationMs: row.duration_ms } : {}),
      checksum: row.checksum,
      status: failed ? ('failed' as const) : ('ready' as const),
      createdAt: row.created_at,
      ...(crop ? { crop } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(hls ? { hls } : {}),
    };
  });
}

/** Public HLS details of an `hls` row; internal fields (segment count, encoder) stay out. */
export function hlsVersionDetails(
  raw: string | null,
): import('../types/index.js').HlsVersionDetails | null {
  const meta = readHlsMetadata(raw);
  if (!meta) return null;
  return {
    packageId: meta.packageId,
    segmentSeconds: meta.segmentSeconds,
    segmentFormat: meta.segmentFormat,
    audio: meta.audio,
    renditions: meta.renditions.map((rendition) => ({ ...rendition })),
  };
}

export async function attachTags(sql: Sql, record: FileRecord): Promise<void> {
  const tags = await sql
    .all<{ tag: string; category: string }>(
      'SELECT tag, category FROM filevora_asset_tags WHERE asset_id = ? ORDER BY category, tag',
      [record.id],
    )
    .catch(() => []);
  record.tags = tags;
  if (record.description) record.description.tags = tags;
}

export function mapTrashReason(
  value: string | null | undefined,
): TrashReason | null {
  if (value === 'user' || value === 'retention') return value;
  return null;
}

/**
 * A missing folder row reads as `parentId: null` and is not rewritten.
 * A trashed folder row still exists, so that id is kept.
 */
export async function mapFile(sql: Sql, row: FileRow): Promise<FileRecord> {
  const storedParent = row.parent_id ?? null;
  let parentId = storedParent;
  if (storedParent) {
    const folder = await sql.get<{ id: string }>(
      `SELECT id FROM filevora_folders WHERE id = ? AND tenant_id = ?`,
      [storedParent, row.tenant_id],
    );
    if (!folder) parentId = null;
  }
  const focusJson = (await hasFocusJsonColumn(sql))
    ? (row.focus_json ?? null)
    : null;
  const manual = readManualFocus(focusJson);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    ownerId: row.owner_id,
    originalName: row.original_name,
    parentId,
    displayName: row.display_name ? row.display_name : row.id,
    declaredMime: row.declared_mime,
    detectedMime: row.detected_mime,
    bytes: row.bytes,
    checksum: row.checksum,
    visibility: row.visibility === 'public' ? 'public' : 'private',
    uploadState: row.upload_state as FileRecord['uploadState'],
    processingState: row.processing_state as FileRecord['processingState'],
    preset: row.preset,
    ...(manual
      ? { focus: { x: manual.x, y: manual.y, source: 'manual' as const } }
      : {}),
    metadata: publicMetadata(row.metadata_json),
    attrs: publicAttrs(safeMeta(row.metadata_json)),
    tags: [],
    libraryHidden: row.library_hidden === 1,
    textContent: row.text_content ?? null,
    pinned: row.pinned === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
    trashedAt: row.trashed_at ?? null,
    purgeAfter: row.purge_after ?? null,
    trashReason: mapTrashReason(row.trash_reason),
    ...(row.describe_requested || row.description_status
      ? {
          description: {
            long: row.description_long ?? null,
            short: row.description_short ?? null,
            status:
              row.description_status === 'pending' ||
              row.description_status === 'done' ||
              row.description_status === 'failed'
                ? row.description_status
                : null,
            error: row.description_error ?? null,
            describedAt: row.described_at ?? null,
            model: row.description_model ?? null,
            tags: [],
          },
        }
      : {}),
    variants: [],
  };
}

export function publicMetadata(raw: string): Record<string, string> {
  const metadata = safeMeta(raw);
  delete metadata.filevoraWebhookSecret;
  return metadata;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function assertUploadFields(input: {
  filename: unknown;
  mimeType: unknown;
  bytes: unknown;
}): void {
  if (
    typeof input?.filename !== 'string' ||
    !input.filename ||
    typeof input.mimeType !== 'string' ||
    !input.mimeType ||
    typeof input.bytes !== 'number' ||
    !Number.isFinite(input.bytes)
  ) {
    throw fail('INVALID_CONFIG', {
      message: 'filename, mimeType, and bytes are required.',
    });
  }
}

/** The `after` cursor that resumes right after this event (ADR 0035). */
export function eventCursorOf(event: {
  createdAt: string;
  id: string;
}): string {
  return Buffer.from(
    JSON.stringify({ createdAt: event.createdAt, id: event.id }),
    'utf8',
  ).toString('base64url');
}

export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
  });
}

export function webhookRequest(value: unknown): WebhookRequest | undefined {
  if (!isRecord(value) || typeof value.url !== 'string') return undefined;
  return {
    url: value.url,
    ...(typeof value.secret === 'string' ? { secret: value.secret } : {}),
  };
}

export function withoutWebhook(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const next = { ...value };
  delete next.webhook;
  return next;
}

export function hostMetadataRecord(input: unknown): Record<string, string> {
  try {
    return metadataObject(input);
  } catch (error) {
    if (isFileSdkError(error)) throw error;
    throw fail('INVALID_CONFIG', {
      message: error instanceof Error ? error.message : 'Invalid metadata.',
    });
  }
}

export function hostMetadataJson(input: unknown): string {
  return JSON.stringify(hostMetadataRecord(input));
}

export function normaliseManualTags(
  tags: Array<{ tag: string; category?: string }>,
): Array<{ tag: string; category: string }> {
  if (!Array.isArray(tags)) {
    throw fail('INVALID_CONFIG', { message: 'tags must be an array.' });
  }
  const seen = new Set<string>();
  const output: Array<{ tag: string; category: string }> = [];
  for (const entry of tags) {
    const tag = entry?.tag?.trim().toLowerCase();
    const category = (entry?.category ?? 'custom').trim().toLowerCase();
    if (!tag || tag.length > 64 || !/^[a-z0-9][a-z0-9_-]*$/.test(tag)) {
      throw fail('INVALID_CONFIG', { message: 'A tag name is invalid.' });
    }
    if (
      ![
        'subject',
        'action',
        'style',
        'purpose',
        'emotion',
        'kind',
        'language',
        'custom',
      ].includes(category)
    ) {
      throw fail('INVALID_CONFIG', { message: 'A tag category is invalid.' });
    }
    const key = `${category}:${tag}`;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push({ tag, category });
  }
  if (output.length > 32) {
    throw fail('INVALID_CONFIG', {
      message: 'An asset can have at most 32 tags.',
    });
  }
  return output;
}

export function quotaFailureMetadata(error: unknown): Record<string, string> {
  if (
    !isFileSdkError(error) ||
    error.code !== 'QUOTA_EXCEEDED' ||
    !error.context
  )
    return {};
  const context = error.context;
  const fields: Record<string, string> = {};
  if (typeof context.limitBytes === 'number') {
    fields.filevoraQuotaLimitBytes = String(context.limitBytes);
  }
  if (typeof context.usedBytes === 'number') {
    fields.filevoraQuotaUsedBytes = String(context.usedBytes);
  }
  if (typeof context.requestedBytes === 'number') {
    fields.filevoraQuotaRequestedBytes = String(context.requestedBytes);
  }
  if (context.scope === 'tenant' || context.scope === 'owner') {
    fields.filevoraQuotaScope = context.scope;
  }
  return fields;
}

export function safeMeta(
  raw: string | null | undefined,
): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {};
    return parsed as Record<string, string>;
  } catch {
    return {};
  }
}

export function remotePathSegment(raw: string): string {
  try {
    return new URL(raw).pathname.split('/').pop() ?? '';
  } catch {
    return '';
  }
}

export function remoteFilename(raw: string): string {
  const name = remotePathSegment(raw);
  return name.length > 0 ? name : 'remote';
}

export function moveParentId(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length === 0) {
    throw fail('FOLDER_NOT_FOUND');
  }
  return value;
}

export function isMostlyText(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  for (const byte of bytes) {
    if (byte === 0) return false;
  }
  return true;
}

export function compatibleMime(declared: string, detected: string): boolean {
  if (
    (declared ===
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
      declared ===
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      declared ===
        'application/vnd.openxmlformats-officedocument.presentationml.presentation') &&
    detected === 'application/zip'
  ) {
    return true;
  }
  return false;
}
