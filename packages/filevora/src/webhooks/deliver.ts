import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ResolvedConfig } from '../config/load.js';
import { createId } from '../ids.js';
import { enqueueProcessingJob, queueScope } from '../queue/processing-queue.js';
import { statusClass } from '../telemetry/attributes.js';
import {
  NOOP_SPAN,
  type Telemetry,
  type TelemetrySpan,
  telemetryFor,
} from '../telemetry/index.js';
import { assertWebhookUrl } from './target.js';

export const WEBHOOK_EVENT_NAMES = [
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
] as const;

export type WebhookEventName = (typeof WEBHOOK_EVENT_NAMES)[number];

export function webhookSignature(
  secret: string,
  timestamp: string,
  body: string,
): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${body}`)
    .digest('hex');
}

/**
 * Check a received webhook against `X-Filevora-Timestamp` and
 * `X-Filevora-Signature`. Pass the raw request body, not re-serialized JSON.
 * Returns false for a bad signature or a timestamp outside the tolerance.
 */
export function verifyWebhookSignature(input: {
  secret: string;
  body: string;
  timestamp: string | number | null | undefined;
  signature: string | null | undefined;
  /** Default 300. */
  toleranceSeconds?: number;
  nowSeconds?: number;
}): boolean {
  const timestamp = String(input.timestamp ?? '');
  const seconds = Number(timestamp);
  if (!/^\d+$/.test(timestamp) || !input.signature || !input.secret)
    return false;
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - seconds) > (input.toleranceSeconds ?? 300)) return false;
  const received = Buffer.from(input.signature.replace(/^sha256=/, ''));
  const expected = Buffer.from(
    webhookSignature(input.secret, timestamp, input.body),
  );
  return (
    received.length === expected.length && timingSafeEqual(received, expected)
  );
}

/** Queue one signed POST. BullMQ retries with the queue backoff. */
export async function enqueueWebhookJob(input: {
  config: ResolvedConfig;
  fileId: string;
  tenantId: string;
  event: WebhookEventName;
  url: string;
  secret: string;
  body: string;
  /** Optional host SQL so the durable job row is written (1.3.0). */
  sql?: import('../metadata/sqlite.js').Sql;
  /** Shared with the event-log outbox row when delivery is driven from it. */
  eventId?: string;
}): Promise<void> {
  await assertWebhookUrl(input.url, input.config);
  const id = `wh_${createId('job')}`;
  const payload = {
    url: input.url,
    secret: input.secret,
    event: input.event,
    body: input.body,
    ...(input.eventId ? { eventId: input.eventId } : {}),
  };
  if (input.sql) {
    const { insertJobRow, safeJobDescriptor } =
      await import('../jobs/store.js');
    await insertJobRow(input.sql, {
      id,
      tenantId: input.tenantId,
      fileId: input.fileId,
      type: 'webhook',
      maxAttempts: input.config.queue.maxAttempts,
      descriptor: safeJobDescriptor('webhook', payload),
    }).catch(() => undefined);
  }
  // Telemetry (ADR 0037): no handle passed on purpose. Runs in the context of
  // the request or job that recorded the event (`currentTelemetry()`), so the
  // webhook job's span links back to it through its enqueue span.
  await enqueueProcessingJob({
    env: input.config.env,
    redisUrl: input.config.queue.redisUrl,
    id,
    fileId: input.fileId,
    tenantId: input.tenantId,
    type: 'webhook',
    payload,
    maxAttempts: input.config.queue.maxAttempts,
    backoffMs: input.config.queue.backoffBaseMs,
    scope: queueScope(input.config),
    failedRetentionDays: input.config.jobs.failedRetentionDays,
  });
}

/**
 * POST the progress JSON. 5xx and network errors throw so BullMQ retries.
 * 4xx does not retry.
 */
export function postWebhook(input: {
  url: string;
  secret: string;
  event: string;
  body: string;
  config: ResolvedConfig;
}): Promise<void> {
  // The config is at hand, so the handle comes from it (not only from the
  // active context): a delivery outside any Filevora span is traced too.
  const tel = telemetryFor(input.config);
  if (!tel.active) return sendWebhook(input, NOOP_SPAN, undefined);
  // Telemetry (ADR 0037, D10): one CLIENT span per POST. The URL and host
  // are never recorded. `traceparent`/`tracestate` go out only with
  // `telemetry.propagateWebhooks` (never `baggage`); a host fetch/undici
  // auto-instrumentation can still add its own headers, which Filevora does
  // not control.
  return tel.span(
    'filevora.webhook.deliver',
    () => ({ 'filevora.webhook.event': input.event }),
    (span) =>
      sendWebhook(
        input,
        span,
        input.config.telemetry?.propagateWebhooks === true
          ? tel.injectCarrier()
          : undefined,
        tel,
      ),
    { kind: 'client' },
  );
}

/**
 * `filevora.webhook.delivery.count` (D17). A blocked target or a network
 * error has no status: `failed` without `filevora.status_class`.
 */
function countDelivery(tel: Telemetry | undefined, status?: number): void {
  if (!tel?.metering) return;
  tel.count('filevora.webhook.delivery.count', 1, {
    'filevora.outcome':
      status !== undefined && status >= 200 && status < 300
        ? 'succeeded'
        : 'failed',
    'filevora.status_class':
      status === undefined ? undefined : statusClass(status),
  });
}

async function sendWebhook(
  input: {
    url: string;
    secret: string;
    event: string;
    body: string;
    config: ResolvedConfig;
  },
  span: TelemetrySpan,
  traceHeaders: Record<string, string> | undefined,
  tel?: Telemetry,
): Promise<void> {
  try {
    await assertWebhookUrl(input.url, input.config);
  } catch (error) {
    countDelivery(tel);
    throw error;
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  let response: Response;
  try {
    response = await fetch(input.url, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        'x-filevora-event': input.event,
        'x-filevora-timestamp': timestamp,
        // The signature covers `timestamp.body` only; trace headers below
        // are not signed and do not change it.
        'x-filevora-signature': `sha256=${webhookSignature(input.secret, timestamp, input.body)}`,
        ...(traceHeaders?.traceparent
          ? { traceparent: traceHeaders.traceparent }
          : {}),
        ...(traceHeaders?.traceparent && traceHeaders.tracestate
          ? { tracestate: traceHeaders.tracestate }
          : {}),
      },
      body: input.body,
    });
  } catch (error) {
    // Network error: no status. The job retries (BullMQ backoff).
    countDelivery(tel);
    span.set({
      'filevora.outcome': 'failed',
      'filevora.error.code': 'WEBHOOK_DELIVERY_FAILED',
    });
    throw error;
  }
  const ok = response.status >= 200 && response.status < 300;
  countDelivery(tel, response.status);
  span.set({
    'http.response.status_code': response.status,
    'filevora.outcome': ok ? 'succeeded' : 'failed',
    ...(ok ? {} : { 'filevora.error.code': 'WEBHOOK_DELIVERY_FAILED' }),
  });
  if (
    response.status >= 300 &&
    response.status < 500 &&
    response.status !== 429
  ) {
    const error = new Error(`Webhook returned ${response.status}.`);
    error.name = 'UnrecoverableError';
    throw error;
  }
  if (!response.ok) {
    throw new Error(`Webhook returned ${response.status}.`);
  }
}
