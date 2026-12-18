import type { EventListFilter } from './service-model.js';
import type { Principal } from '../types/index.js';
import type { RecordedEvent } from '../webhooks/notify.js';
import type { RequestContext } from './request-context.js';
import type { ServiceHandle } from './service-runtime.js';
import type { Sql } from '../metadata/sqlite.js';
import type { WebhookBodyExtras } from '../webhooks/payload.js';
import {
  WEBHOOK_EVENT_NAMES,
  type WebhookEventName,
} from '../webhooks/deliver.js';
import {
  assertWebhookUrl,
  webhookFields,
  type WebhookRequest,
} from '../webhooks/target.js';
import { eventCursorOf, pause } from './service-helpers.js';
import { fail } from '../errors/error.js';

/**
 * Re-send logged events to a webhook URL with fresh signed URLs.
 * Opt-in operator recovery; respects webhook URL safety rules.
 */
export async function replayEvents(
  rt: ServiceHandle,
  ctx: RequestContext,
  input: {
    to: string;
    after: string;
    secret?: string;
    types?: string[];
    limit?: number;
  },
): Promise<{ replayed: number; nextCursor: string | null }> {
  return rt.traced(ctx, 'events.read', {}, async () => {
    const result = await rt.replayToWebhook(ctx, input);
    rt.tel.setAttributes({ 'filevora.count': result.replayed });
    return result;
  });
}

export async function replayToWebhook(
  rt: ServiceHandle,
  ctx: RequestContext,
  input: Parameters<ServiceHandle['replayEvents']>[1],
): Promise<{ replayed: number; nextCursor: string | null }> {
  const { assertWebhookUrl } = await import('../webhooks/target.js');
  const { enqueueWebhookJob } = await import('../webhooks/deliver.js');
  const { webhookProgress, buildWebhookBody } =
    await import('../webhooks/payload.js');
  await assertWebhookUrl(input.to, rt.config);
  const secret = input.secret || rt.config.webhooks.secret;
  if (!secret) {
    throw fail('WEBHOOK_REJECTED', {
      message: 'A webhook secret is required to replay events.',
    });
  }
  const sql = await rt.db();
  const page = await rt.queryEvents(ctx, {
    after: input.after,
    ...(input.types ? { types: input.types } : {}),
    limit: input.limit ?? 50,
  });
  let replayed = 0;
  for (const event of page.events) {
    if (!event.fileId) continue;
    if (!(WEBHOOK_EVENT_NAMES as readonly string[]).includes(event.type))
      continue;
    const progress = await webhookProgress(sql, rt.config, event.fileId);
    const body = buildWebhookBody(
      progress,
      event.type as WebhookEventName,
      {},
      event.id,
    );
    await enqueueWebhookJob({
      config: rt.config,
      fileId: event.fileId,
      tenantId: ctx.principal.tenantId,
      event: event.type as WebhookEventName,
      url: input.to,
      secret,
      body: JSON.stringify(body),
      sql,
      eventId: event.id,
    });
    replayed += 1;
  }
  if (rt.config.processing.mode !== 'sync') rt.ensureWorker();
  return { replayed, nextCursor: page.nextCursor };
}

/**
 * Poll the durable event log with a settle-window cursor (ADR 0035).
 *
 * Telemetry (D13): the `filevora.events.read` span covers the first query
 * only and ends before a long poll starts waiting; a re-query that returns
 * events gets its own short sibling span. Waiting never has a span.
 */
export async function listEvents(
  rt: ServiceHandle,
  ctx: RequestContext,
  filter: {
    after?: string;
    types?: string[];
    fileId?: string;
    limit?: number;
    waitMs?: number;
    /** Aborts a pending long poll (SSE disconnect, watchEvents stop). */
    signal?: AbortSignal;
  } = {},
): Promise<import('../types/index.js').EventPage> {
  const maxWait = rt.eventWaitMs(filter.waitMs);
  const page = await rt.traced(
    ctx,
    'events.read',
    {
      'filevora.events.long_poll': maxWait > 0,
      'filevora.events.wait_ms': maxWait,
    },
    async () => {
      const first = await rt.queryEvents(ctx, filter);
      rt.tel.setAttributes({
        'filevora.events.count': first.events.length,
      });
      return first;
    },
  );
  if (page.events.length > 0 || maxWait <= 0) return page;
  return rt.waitForEvents(ctx, filter, maxWait, page);
}

/** The long-poll wait, capped by `events.maxWaitSeconds`. */
export function eventWaitMs(
  rt: ServiceHandle,
  waitMs: number | undefined,
): number {
  return Math.min(
    Math.max(waitMs ?? 0, 0),
    rt.config.events.maxWaitSeconds * 1000,
  );
}

/**
 * The first poll of `watchEvents` with telemetry on: `listEvents` with the
 * first query as the `filevora.events.stream` span (it validates the cursor,
 * so a failure shows on that span) and the wait untraced, like the SSE route.
 */
export async function firstWatchPage(
  rt: ServiceHandle,
  ctx: RequestContext,
  filter: EventListFilter,
): Promise<import('../types/index.js').EventPage> {
  const tel = rt.tel;
  const maxWait = rt.eventWaitMs(filter.waitMs);
  const page = await tel.span(
    'filevora.events.stream',
    { 'filevora.operation': 'events.read' },
    () => tel.suppressed(() => rt.queryEvents(ctx, filter)),
  );
  if (page.events.length > 0 || maxWait <= 0) return page;
  return tel.suppressed(() => rt.waitForEvents(ctx, filter, maxWait, page));
}

/** One event-log query. No telemetry of its own. */
export async function queryEvents(
  rt: ServiceHandle,
  ctx: RequestContext,
  filter: EventListFilter,
): Promise<import('../types/index.js').EventPage> {
  const sql = await rt.db();
  const { listEventRows, EVENT_SETTLE_WINDOW_MS } =
    await import('../events/outbox.js');
  return listEventRows(sql, {
    tenantId: ctx.principal.tenantId,
    retentionDays: rt.config.events.retentionDays,
    settleWindowMs: rt.eventSettleWindowMs(EVENT_SETTLE_WINDOW_MS),
    ...(filter.after ? { after: filter.after } : {}),
    ...(filter.types ? { types: filter.types } : {}),
    ...(filter.fileId ? { fileId: filter.fileId } : {}),
    ...(filter.limit !== undefined ? { limit: filter.limit } : {}),
  });
}

/** Production uses the ADR settle window; tests skip it for speed. */
export function eventSettleWindowMs(
  rt: ServiceHandle,
  windowMs: number,
): number {
  return rt.config.env === 'test' ? 0 : windowMs;
}

/** The long-poll wait after an empty first query. Runs outside any span. */
export async function waitForEvents(
  rt: ServiceHandle,
  ctx: RequestContext,
  filter: EventListFilter,
  maxWait: number,
  empty: import('../types/index.js').EventPage,
): Promise<import('../types/index.js').EventPage> {
  const { waitForEventWake, EVENT_SETTLE_WINDOW_MS } =
    await import('../events/outbox.js');
  const settleWindowMs = rt.eventSettleWindowMs(EVENT_SETTLE_WINDOW_MS);
  let page = empty;
  const deadline = Date.now() + maxWait;
  // Long poll: Redis pub/sub is only a wake-up hint, the database is the
  // source of truth. A wake can arrive before the writer commits, for an
  // event another filter excludes, or inside the settle window, so loop
  // until a visible event exists or the wait ends.
  while (!filter.signal?.aborted) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    let woke = false;
    if (rt.config.queue.redisUrl) {
      woke = await waitForEventWake({
        redisUrl: rt.config.queue.redisUrl,
        tenantId: ctx.principal.tenantId,
        waitMs: Math.min(remaining, 1_000),
        ...(filter.signal ? { signal: filter.signal } : {}),
      });
    } else {
      await pause(Math.min(remaining, 1_000), filter.signal);
    }
    if (filter.signal?.aborted) break;
    if (woke && settleWindowMs > 0) {
      await pause(
        Math.min(settleWindowMs, Math.max(deadline - Date.now(), 0)),
        filter.signal,
      );
    }
    page = await rt.requeryEvents(ctx, filter);
    if (page.events.length > 0) return page;
  }
  return page;
}

/**
 * A long-poll re-query. Empty results (one per wake or second of waiting)
 * record nothing; a result with events, or a failure, is recorded as a
 * short `filevora.events.read` span covering the query (D13).
 */
export async function requeryEvents(
  rt: ServiceHandle,
  ctx: RequestContext,
  filter: EventListFilter,
): Promise<import('../types/index.js').EventPage> {
  const tel = rt.tel;
  if (!tel.active) return rt.queryEvents(ctx, filter);
  const startTime = Date.now();
  const attrs = (count?: number) => ({
    'filevora.operation': 'events.read',
    'filevora.events.long_poll': true,
    'filevora.events.count': count,
    'filevora.tenant.id': ctx.principal.tenantId,
  });
  let page: import('../types/index.js').EventPage;
  try {
    page = await tel.suppressed(() => rt.queryEvents(ctx, filter));
  } catch (error) {
    return tel.span(
      'filevora.events.read',
      attrs(),
      () => {
        throw error;
      },
      { startTime },
    );
  }
  if (page.events.length > 0) {
    await tel.span(
      'filevora.events.read',
      attrs(page.events.length),
      () => undefined,
      { startTime },
    );
  }
  return page;
}

/**
 * Async iterator over the event log. Keeps its own cursor and reconnects
 * by re-polling after gaps (at-least-once; dedupe by event id).
 */
export async function* watchEvents(
  rt: ServiceHandle,
  ctx: RequestContext,
  opts: {
    after?: string;
    types?: string[];
    fileId?: string;
    intervalMs?: number;
    signal?: AbortSignal;
  } = {},
): AsyncGenerator<import('../types/index.js').FilevoraEvent, void, undefined> {
  let cursor = opts.after;
  const intervalMs = opts.intervalMs ?? 500;
  const seen = new Set<string>();
  const tel = rt.tel;
  // Telemetry (D13): the first poll's query is one `filevora.events.stream`
  // span; every later poll (and every wait) runs with Filevora spans
  // suppressed, so a long-lived watcher never emits a span per poll.
  let first = true;
  while (!opts.signal?.aborted) {
    const filter: EventListFilter = {
      ...(cursor ? { after: cursor } : {}),
      ...(opts.types ? { types: opts.types } : {}),
      ...(opts.fileId ? { fileId: opts.fileId } : {}),
      waitMs: intervalMs,
      limit: 100,
      ...(opts.signal ? { signal: opts.signal } : {}),
    };
    const page = !tel.active
      ? await rt.listEvents(ctx, filter)
      : first
        ? await rt.firstWatchPage(ctx, filter)
        : await tel.suppressed(() => rt.listEvents(ctx, filter));
    first = false;
    for (const event of page.events) {
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      yield event;
    }
    if (page.nextCursor) cursor = page.nextCursor;
    else if (page.events.length > 0) {
      const last = page.events[page.events.length - 1]!;
      cursor = eventCursorOf(last);
    }
    if (opts.signal?.aborted) return;
    if (page.events.length === 0) {
      await pause(intervalMs, opts.signal);
    }
  }
}

/**
 * Outbox write for a lifecycle event inside the caller's SQL transaction:
 * the event commits or rolls back with the state change (ADR 0035). The
 * long-poll wake and webhook push wait for `deliverLifecycleEvent`.
 */
export async function recordLifecycleEvent(
  rt: ServiceHandle,
  sql: Sql,
  fileId: string,
  ctx: { principal: Principal },
  event: 'file.trashed' | 'file.restored' | 'file.purged',
  extras: WebhookBodyExtras = {},
): Promise<RecordedEvent> {
  const { recordAssetEvent } = await import('../webhooks/notify.js');
  return recordAssetEvent(
    sql,
    rt.config,
    { fileId, tenantId: ctx.principal.tenantId },
    event,
    { extras, actor: ctx.principal.id, deferWake: true },
  );
}

/** After commit: wake long pollers and enqueue the webhook push (best-effort). */
export async function deliverLifecycleEvent(
  rt: ServiceHandle,
  recorded: RecordedEvent | undefined,
): Promise<void> {
  if (!recorded) return;
  try {
    const sql = await rt.db();
    const { deliverRecordedEvent, publishCommittedWake } =
      await import('../webhooks/notify.js');
    await publishCommittedWake(rt.config, recorded.tenantId);
    await deliverRecordedEvent(sql, rt.config, recorded);
    if (rt.config.processing.mode !== 'sync') rt.ensureWorker();
  } catch {
    // The event is durable; delivery problems never fail the mutation.
  }
}

/**
 * Always write trash lifecycle events to the outbox; enqueue webhook when
 * configured. Uses webhookProgress so trashed/tombstoned rows still produce
 * a body (get()/processingSnapshot do not).
 */
export async function queueTrashWebhook(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
  event: 'file.trashed' | 'file.restored' | 'file.purged',
  extras: WebhookBodyExtras = {},
): Promise<void> {
  try {
    const sql = await rt.db();
    const { notifyAssetEvent } = await import('../webhooks/notify.js');
    await notifyAssetEvent(
      sql,
      rt.config,
      { fileId, tenantId: ctx.principal.tenantId },
      event,
      { extras, actor: ctx.principal.id },
    );
    if (rt.config.processing.mode !== 'sync') rt.ensureWorker();
  } catch {
    // Asset state is already stored; event/webhook delivery must not fail the mutation.
  }
}

export async function checkedWebhook(
  rt: ServiceHandle,
  request: WebhookRequest | undefined,
): Promise<Record<string, string>> {
  if (!request?.url && !rt.config.webhooks.url) return {};
  const url = request?.url ?? rt.config.webhooks.url;
  if (!url) return {};
  await assertWebhookUrl(url, rt.config);
  const secret = request?.secret || rt.config.webhooks.secret;
  if (!secret) {
    throw fail('WEBHOOK_REJECTED', {
      message:
        'A webhook URL needs a secret, from the request or FILEVORA_WEBHOOK_SECRET.',
    });
  }
  return webhookFields(
    { url, ...(request?.secret ? { secret: request.secret } : {}) },
    rt.config.webhooks.secret,
  );
}

export async function queueWebhook(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
  event: WebhookEventName,
  payloadExtras?: Record<string, unknown>,
): Promise<void> {
  const sql = await rt.db();
  const { notifyAssetEvent } = await import('../webhooks/notify.js');
  await notifyAssetEvent(
    sql,
    rt.config,
    { fileId, tenantId: ctx.principal.tenantId },
    event,
    {
      actor: ctx.principal.id,
      ...(payloadExtras ? { payloadExtras } : {}),
    },
  );
  if (rt.config.processing.mode !== 'sync') rt.ensureWorker();
}
