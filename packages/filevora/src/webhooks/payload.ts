import type { ResolvedConfig } from '../config/load.js';
import { createId, nowIso } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import type { ProgressEvent } from '../progress/event.js';
import { descriptionProgress } from '../progress/description.js';
import { streamsDetailedProgress } from '../progress/estimate.js';
import {
  plainDeliveryPath,
  resolveSigningSecrets,
  signDeliveryToken,
  versionTokenName,
} from '../security/delivery.js';
import { hlsMasterUrl } from '../security/hls-token.js';
import { readHlsMetadata } from '../hls/metadata.js';
import { versionMetadataSelect } from '../metadata/version-columns.js';
import { resolveSnapshotPlaceholder } from '../placeholders/step.js';
import type { TrashReason } from '../types/index.js';
import type { WebhookEventName } from './deliver.js';

export interface WebhookBodyExtras {
  /** Present on `file.trashed` (and optionally `file.purged`). */
  trashReason?: TrashReason | null;
  /** Present on `file.trashed` (and optionally `file.purged`). */
  purgeAfter?: string | null;
}

export interface WebhookBody extends ProgressEvent {
  schemaVersion: 1;
  /** Unique id per webhook event, safe to use as an idempotency key across retries. */
  eventId: string;
  /** Webhook event type, matching the `X-Filevora-Event` header. */
  event: WebhookEventName;
  /** ISO-8601 UTC timestamp when the webhook event was created. */
  timestamp: string;
  /** Why the file was trashed; set on trash lifecycle events when known. */
  trashReason?: TrashReason | null;
  /** Earliest auto-purge time; set on trash lifecycle events when known. */
  purgeAfter?: string | null;
}

/** Wrap a progress snapshot in the versioned webhook body envelope. */
export function buildWebhookBody(
  progress: ProgressEvent,
  event: WebhookEventName,
  extras: WebhookBodyExtras = {},
  /** Shared with the event-log outbox row when provided. */
  eventId?: string,
): WebhookBody {
  return {
    ...progress,
    schemaVersion: 1,
    eventId: eventId ?? createId('evt'),
    event,
    timestamp: nowIso(),
    ...(extras.trashReason !== undefined
      ? { trashReason: extras.trashReason }
      : {}),
    ...(extras.purgeAfter !== undefined
      ? { purgeAfter: extras.purgeAfter }
      : {}),
  };
}

const TERMINAL = new Set([
  'none',
  'ready',
  'partially_ready',
  'failed',
  'quarantined',
  'deleted',
]);

/** Progress JSON for a webhook. Version URLs match the delivery tokens. */
export async function webhookProgress(
  sql: Sql,
  config: ResolvedConfig,
  fileId: string,
): Promise<ProgressEvent> {
  const row = await sql.get<{
    upload_state: string;
    processing_state: string;
    detected_mime: string | null;
    declared_mime: string;
    bytes: number;
    checksum: string | null;
    metadata_json: string;
    original_name: string;
    original_object_key: string | null;
    visibility: string | null;
    url_salt: string | null;
    description_status?: string | null;
    trashed_at?: string | null;
    deleted_at?: string | null;
    parent_id?: string | null;
  }>(
    `SELECT upload_state, processing_state, detected_mime, declared_mime, bytes, checksum,
            metadata_json, original_name, original_object_key, visibility, url_salt,
            description_status, trashed_at, deleted_at, parent_id
     FROM files WHERE id = ?`,
    [fileId],
  );
  if (!row) {
    return {
      schemaVersion: 1,
      fileId,
      parentId: null,
      jobId: null,
      phase: 'processing',
      state: 'failed',
      percentage: null,
      etaMs: null,
      quiet: true,
      terminal: true,
    };
  }
  const meta = parseMeta(row.metadata_json);
  const failed = row.processing_state === 'failed';
  const terminal = TERMINAL.has(row.processing_state);
  const description = descriptionProgress({
    status: row.description_status,
    processingState: row.processing_state,
  });
  const event: ProgressEvent = {
    schemaVersion: 1,
    fileId,
    parentId: row.parent_id ?? null,
    jobId: meta.filevoraJobId ?? null,
    phase: 'processing',
    state: row.processing_state,
    percentage: null,
    etaMs: null,
    quiet: !streamsDetailedProgress(row.detected_mime),
    terminal,
    ...(meta.filevoraImportError || meta.filevoraSafetyError
      ? { errorCode: meta.filevoraImportError ?? meta.filevoraSafetyError }
      : {}),
    ...(description ? { description } : {}),
  };
  // Trash lifecycle webhooks (file.trashed / file.purged) must not mint delivery
  // URLs or bump last_accessed_at: delivery is revoked while trashed, and purged
  // rows no longer have object bytes.
  if (
    row.trashed_at ||
    row.deleted_at ||
    row.processing_state === 'deleted' ||
    !terminal ||
    row.upload_state !== 'verified' ||
    failed ||
    !row.checksum
  ) {
    if (row.upload_state === 'verified') {
      const placeholder = await resolveSnapshotPlaceholder(sql, fileId);
      if (placeholder !== undefined) event.placeholder = placeholder;
    }
    return event;
  }
  const base = (config.publicBaseUrl ?? 'http://localhost').replace(/\/$/, '');
  const exp = Math.floor(Date.now() / 1000) + config.delivery.urlTtlSeconds;
  const secrets = resolveSigningSecrets(config);
  const secret = secrets[0] ?? '';
  const visibility = row.visibility === 'public' ? 'public' : 'private';
  const salt = row.url_salt ?? '';
  const signed = (version: string) =>
    `${base}/content/${signDeliveryToken(secret, {
      fileId,
      version: versionTokenName(version),
      exp,
      salt,
    })}`;
  let originalUrl =
    visibility === 'public'
      ? `${base}${plainDeliveryPath(fileId, '_original')}`
      : signed('original');
  if (visibility === 'private' && row.original_object_key) {
    const { createS3Storage } = await import('../storage/s3.js');
    const storage = createS3Storage(config.storage.s3);
    try {
      if (storage.signDownload) {
        const presigned = await storage.signDownload({
          key: row.original_object_key,
          expiresInSeconds: config.delivery.urlTtlSeconds,
          contentType: row.detected_mime ?? row.declared_mime,
          fileName: row.original_name,
        });
        originalUrl = presigned.url;
      }
    } finally {
      await storage.close?.();
    }
  }
  // Do not bump last_accessed_at here. webhookProgress is used for the event
  // outbox and webhook bodies; retention must only treat real delivery
  // (getDeliveryUrls / signed content) as access (ADR 0035 + retention docs).
  const versions: NonNullable<ProgressEvent['versions']> = {
    _original: {
      version: '_original',
      status: 'ready',
      url: originalUrl,
      mime: row.detected_mime ?? row.declared_mime,
      bytes: row.bytes,
    },
  };
  const variants = await sql.all<{
    id: string;
    name: string;
    mime: string;
    bytes: number;
    metadata_json: string | null;
  }>(
    `SELECT id, name, mime, bytes, ${await versionMetadataSelect(sql)} FROM variants WHERE file_id = ? AND status = 'ready' ORDER BY name ASC`,
    [fileId],
  );
  for (const variant of variants) {
    // HLS master URL (package-scoped token), never `/content/{token}`. A
    // pre-1.4 custom version named `hls` has no package and keeps its URL.
    const hls =
      variant.name === 'hls' ? readHlsMetadata(variant.metadata_json) : null;
    const packageId = hls?.packageId;
    if (hls && packageId) {
      versions[variant.name] = {
        version: variant.name,
        status: 'ready',
        url: hlsMasterUrl({
          baseUrl: base,
          secret,
          fileId,
          packageId,
          salt,
          visibility,
          exp: Math.floor(Date.now() / 1000) + config.hls.urlTtlSeconds,
        }),
        mime: variant.mime,
        bytes: variant.bytes,
        // @experimental Package details (no URLs: stored events keep them).
        hls: {
          packageId,
          segmentSeconds: hls.segmentSeconds,
          segmentFormat: hls.segmentFormat,
          audio: hls.audio,
          renditions: hls.renditions.map((rendition) => ({ ...rendition })),
        },
      };
      continue;
    }
    versions[variant.name] = {
      version: variant.name,
      status: 'ready',
      url:
        visibility === 'public'
          ? `${base}${plainDeliveryPath(fileId, variant.name)}`
          : signed(variant.name),
      mime: variant.mime,
      bytes: variant.bytes,
    };
  }
  event.versions = versions;
  const placeholder = await resolveSnapshotPlaceholder(sql, fileId);
  if (placeholder !== undefined) event.placeholder = placeholder;
  return event;
}

function parseMeta(raw: string | undefined): Record<string, string> {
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
