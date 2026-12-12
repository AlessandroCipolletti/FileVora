import type { ResolvedConfig } from '../config/load.js';
import { createId } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import { insertEventRow } from '../events/outbox.js';
import { enqueueWebhookJob, type WebhookEventName } from './deliver.js';
import {
  buildWebhookBody,
  webhookProgress,
  type WebhookBody,
  type WebhookBodyExtras,
} from './payload.js';

export interface NotifyAssetEventOptions {
  extras?: WebhookBodyExtras;
  actor?: string;
  /** Pre-assigned event id (shared with webhook body). */
  eventId?: string;
  /** Extra fields merged into the stored/webhook payload (e.g. jobId). */
  payloadExtras?: Record<string, unknown>;
}

/**
 * Always write a durable event-log row (ADR 0035 outbox). When a webhook URL and
 * secret exist, enqueue delivery with the same eventId and a body that still
 * includes signed URLs. Failures never roll back the asset state change.
 */
export async function notifyAssetEvent(
  sql: Sql,
  config: ResolvedConfig,
  target: { fileId: string; tenantId: string },
  event: WebhookEventName,
  options: NotifyAssetEventOptions = {},
): Promise<string | undefined> {
  try {
    const progress = await webhookProgress(sql, config, target.fileId);
    const eventId = options.eventId ?? createId('evt');
    const payload = buildWebhookBody(
      progress,
      event,
      options.extras ?? {},
      eventId,
    );
    const enriched: WebhookBody & Record<string, unknown> = {
      ...payload,
      ...(options.payloadExtras ?? {}),
    };
    await insertEventRow(sql, {
      id: eventId,
      tenantId: target.tenantId,
      fileId: target.fileId,
      type: event,
      schemaVersion: 1,
      payload: enriched as unknown as Record<string, unknown>,
      actor: options.actor ?? 'system',
      redisUrl: config.queue.redisUrl,
    });

    const row = await sql.get<{ metadata_json: string }>(
      'SELECT metadata_json FROM files WHERE id = ?',
      [target.fileId],
    );
    const meta = parseMeta(row?.metadata_json);
    const url = meta.filevoraWebhookUrl || config.webhooks.url;
    const secret = meta.filevoraWebhookSecret || config.webhooks.secret;
    if (!url || !secret) return eventId;

    await enqueueWebhookJob({
      config,
      fileId: target.fileId,
      tenantId: target.tenantId,
      event,
      url,
      secret,
      body: JSON.stringify(enriched),
      sql,
      eventId,
    });
    return eventId;
  } catch {
    // Nothing to do. The asset state is already stored.
    return undefined;
  }
}

/**
 * Record a non-file (or thin) lifecycle event such as job.failed / job.retried
 * or an audit action. Always durable; webhook only when configured and fileId
 * is set.
 */
export async function recordSystemEvent(
  sql: Sql,
  config: ResolvedConfig,
  input: {
    tenantId: string;
    fileId?: string | null;
    type: string;
    payload: Record<string, unknown>;
    actor?: string;
    eventId?: string;
    /** When true and fileId+webhook configured, also enqueue a webhook. */
    webhook?: boolean;
  },
): Promise<string> {
  const eventId = input.eventId ?? createId('evt');
  const timestamp = new Date().toISOString();
  const envelope: Record<string, unknown> = {
    schemaVersion: 1,
    eventId,
    event: input.type,
    timestamp,
    ...(input.fileId ? { fileId: input.fileId } : {}),
    ...input.payload,
  };
  await insertEventRow(sql, {
    id: eventId,
    tenantId: input.tenantId,
    fileId: input.fileId ?? null,
    type: input.type,
    schemaVersion: 1,
    payload: envelope,
    actor: input.actor ?? 'system',
    redisUrl: config.queue.redisUrl,
  });

  if (
    input.webhook &&
    input.fileId &&
    (WEBHOOK_EVENT_SET as Set<string>).has(input.type)
  ) {
    const row = await sql.get<{ metadata_json: string }>(
      'SELECT metadata_json FROM files WHERE id = ?',
      [input.fileId],
    );
    const meta = parseMeta(row?.metadata_json);
    const url = meta.filevoraWebhookUrl || config.webhooks.url;
    const secret = meta.filevoraWebhookSecret || config.webhooks.secret;
    if (url && secret) {
      // Fresh URLs for wire delivery when this is a progress-shaped event.
      let body: Record<string, unknown> = envelope;
      try {
        const progress = await webhookProgress(sql, config, input.fileId);
        body = {
          ...buildWebhookBody(
            progress,
            input.type as WebhookEventName,
            {},
            eventId,
          ),
          ...input.payload,
        };
      } catch {
        // Keep the stored envelope without signed URLs.
      }
      await enqueueWebhookJob({
        config,
        fileId: input.fileId,
        tenantId: input.tenantId,
        event: input.type as WebhookEventName,
        url,
        secret,
        body: JSON.stringify(body),
        sql,
        eventId,
      }).catch(() => undefined);
    }
  }
  return eventId;
}

const WEBHOOK_EVENT_SET = new Set<string>([
  'upload.completed',
  'processing.completed',
  'processing.failed',
  'transform.completed',
  'description.completed',
  'description.failed',
  'file.trashed',
  'file.restored',
  'file.purged',
  'job.failed',
  'job.retried',
]);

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
