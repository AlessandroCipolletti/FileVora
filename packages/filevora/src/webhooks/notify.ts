import type { ResolvedConfig } from '../config/load.js';
import { createId } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import { insertEventRow, publishEventWake } from '../events/outbox.js';
import { currentTelemetry, telemetryFor } from '../telemetry/index.js';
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
  /**
   * Skip the Redis long-poll wake on insert. Callers writing inside a SQL
   * transaction set this and call `publishCommittedWake` after commit, so a
   * waiter is never woken before the row is visible.
   */
  deferWake?: boolean;
}

/** An outbox row that was written, plus what a webhook push needs. */
export interface RecordedEvent {
  eventId: string;
  tenantId: string;
  fileId: string | null;
  type: string;
  /** Wire body for the webhook push (asset events keep their signed URLs). */
  webhookBody: Record<string, unknown>;
  /** Whether this event may also be pushed as a webhook. */
  webhook: boolean;
}

/**
 * Write the durable event-log row for an asset event (ADR 0035 outbox).
 * Throws on failure so a caller inside `sql.transaction` rolls back with it.
 * The stored payload has no signed URLs; the returned `webhookBody` does.
 */
export async function recordAssetEvent(
  sql: Sql,
  config: ResolvedConfig,
  target: { fileId: string; tenantId: string },
  event: WebhookEventName,
  options: NotifyAssetEventOptions = {},
): Promise<RecordedEvent> {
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
    redisUrl: options.deferWake ? null : config.queue.redisUrl,
  });
  eventWritten(config, event, eventId, target.tenantId);
  return {
    eventId,
    tenantId: target.tenantId,
    fileId: target.fileId,
    type: event,
    webhookBody: enriched as unknown as Record<string, unknown>,
    webhook: true,
  };
}

/**
 * Enqueue the webhook push for an already-logged event, when the file or the
 * config has a target. Runs after the outbox row is committed; failures are
 * swallowed (the event stays in the log, and a failed delivery is a `webhook`
 * job the host can see and retry).
 */
export async function deliverRecordedEvent(
  sql: Sql,
  config: ResolvedConfig,
  recorded: RecordedEvent,
): Promise<void> {
  if (!recorded.webhook || !recorded.fileId) return;
  if (!WEBHOOK_EVENT_SET.has(recorded.type)) return;
  try {
    const row = await sql.get<{ metadata_json: string }>(
      'SELECT metadata_json FROM files WHERE id = ?',
      [recorded.fileId],
    );
    const meta = parseMeta(row?.metadata_json);
    const url = meta.filevoraWebhookUrl || config.webhooks.url;
    const secret = meta.filevoraWebhookSecret || config.webhooks.secret;
    if (!url || !secret) return;
    await enqueueWebhookJob({
      config,
      fileId: recorded.fileId,
      tenantId: recorded.tenantId,
      event: recorded.type as WebhookEventName,
      url,
      secret,
      body: JSON.stringify(recorded.webhookBody),
      sql,
      eventId: recorded.eventId,
    });
  } catch {
    // The event is already durable in the log.
  }
}

/** Long-poll wake for rows written with `deferWake`, once they are committed. */
export async function publishCommittedWake(
  config: ResolvedConfig,
  tenantId: string,
): Promise<void> {
  if (!config.queue.redisUrl) return;
  await publishEventWake(config.queue.redisUrl, tenantId).catch(
    () => undefined,
  );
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
  let recorded: RecordedEvent;
  try {
    recorded = await recordAssetEvent(sql, config, target, event, options);
  } catch {
    // Nothing to do. The asset state is already stored.
    return undefined;
  }
  await deliverRecordedEvent(sql, config, recorded);
  return recorded.eventId;
}

export interface SystemEventInput {
  tenantId: string;
  fileId?: string | null;
  type: string;
  payload: Record<string, unknown>;
  actor?: string;
  eventId?: string;
  /** When true and fileId+webhook configured, also enqueue a webhook. */
  webhook?: boolean;
  /** See NotifyAssetEventOptions.deferWake. */
  deferWake?: boolean;
}

/**
 * Write a non-file (or thin) lifecycle event such as job.failed / job.retried
 * or an audit action. Throws on failure (transaction-safe). The webhook body
 * is rebuilt with fresh URLs when the event is progress-shaped.
 */
export async function recordSystemEventRow(
  sql: Sql,
  config: ResolvedConfig,
  input: SystemEventInput,
): Promise<RecordedEvent> {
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
    redisUrl: input.deferWake ? null : config.queue.redisUrl,
  });
  eventWritten(config, input.type, eventId, input.tenantId);
  let webhookBody: Record<string, unknown> = envelope;
  if (input.webhook && input.fileId && WEBHOOK_EVENT_SET.has(input.type)) {
    try {
      const progress = await webhookProgress(sql, config, input.fileId);
      webhookBody = {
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
  }
  return {
    eventId,
    tenantId: input.tenantId,
    fileId: input.fileId ?? null,
    type: input.type,
    webhookBody,
    webhook: input.webhook === true,
  };
}

/**
 * Record a non-file (or thin) lifecycle event such as job.failed / job.retried
 * or an audit action. Always durable; webhook only when configured and fileId
 * is set.
 */
export async function recordSystemEvent(
  sql: Sql,
  config: ResolvedConfig,
  input: SystemEventInput,
): Promise<string> {
  const recorded = await recordSystemEventRow(sql, config, input);
  await deliverRecordedEvent(sql, config, recorded);
  return recorded.eventId;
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

/**
 * D11: a span event on the active Filevora span, so a trace backend finds the
 * trace for an event id. Never the payload. A no-op outside a Filevora span.
 * Plus `filevora.events.written` (D17) from the config's handle, so writes
 * outside any Filevora span count too. Like the span event, a write inside a
 * transaction that later rolls back is still counted.
 */
function eventWritten(
  config: ResolvedConfig,
  type: string,
  eventId: string,
  tenantId: string,
): void {
  currentTelemetry().spanEvent('filevora.event.written', {
    'filevora.event.type': type,
    'filevora.event.id': eventId,
  });
  const tel = telemetryFor(config);
  if (tel.metering) {
    tel.count('filevora.events.written', 1, {
      'filevora.event.type': type,
      'filevora.tenant.id': tenantId,
    });
  }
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
