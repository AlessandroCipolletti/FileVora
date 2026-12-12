import type { ResolvedConfig } from '../config/load.js';
import type { Sql } from '../metadata/sqlite.js';
import { enqueueWebhookJob, type WebhookEventName } from './deliver.js';
import { buildWebhookBody, webhookProgress } from './payload.js';

/**
 * Queue the signed webhook for an asset event, using the per-asset target when the upload set
 * one and the configured default otherwise. Delivery is queued separately, so a snapshot or
 * queue problem here never fails the encode or the description that triggered it.
 */
export async function notifyAssetEvent(
  sql: Sql,
  config: ResolvedConfig,
  target: { fileId: string; tenantId: string },
  event: WebhookEventName,
): Promise<void> {
  try {
    const row = await sql.get<{ metadata_json: string }>(
      'SELECT metadata_json FROM files WHERE id = ?',
      [target.fileId],
    );
    const meta = parseMeta(row?.metadata_json);
    const url = meta.filevoraWebhookUrl || config.webhooks.url;
    const secret = meta.filevoraWebhookSecret || config.webhooks.secret;
    if (!url || !secret) return;
    const progress = await webhookProgress(sql, config, target.fileId);
    const payload = buildWebhookBody(progress, event);
    await enqueueWebhookJob({
      config,
      fileId: target.fileId,
      tenantId: target.tenantId,
      event,
      url,
      secret,
      body: JSON.stringify(payload),
      sql,
      eventId: payload.eventId,
    });
  } catch {
    // Nothing to do. The asset state is already stored.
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
