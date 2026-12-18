import type { EventListFilter } from './service-model.js';
import type { Principal } from '../types/index.js';
import type { RecordedEvent } from '../webhooks/notify.js';
import type { RequestContext } from './request-context.js';
import type { Sql } from '../metadata/sqlite.js';
import type { WebhookBodyExtras } from '../webhooks/payload.js';
import type { WebhookEventName } from '../webhooks/deliver.js';
import type { WebhookRequest } from '../webhooks/target.js';

export interface HostEvents {
  replayEvents(
    ctx: RequestContext,
    input: {
      to: string;
      after: string;
      secret?: string;
      types?: string[];
      limit?: number;
    },
  ): Promise<{ replayed: number; nextCursor: string | null }>;
  replayToWebhook(
    ctx: RequestContext,
    input: {
      to: string;
      after: string;
      secret?: string;
      types?: string[];
      limit?: number;
    },
  ): Promise<{ replayed: number; nextCursor: string | null }>;
  listEvents(
    ctx: RequestContext,
    filter?: {
      after?: string;
      types?: string[];
      fileId?: string;
      limit?: number;
      waitMs?: number;
      /** Aborts a pending long poll (SSE disconnect, watchEvents stop). */
      signal?: AbortSignal;
    },
  ): Promise<import('../types/index.js').EventPage>;
  eventWaitMs(waitMs: number | undefined): number;
  firstWatchPage(
    ctx: RequestContext,
    filter: EventListFilter,
  ): Promise<import('../types/index.js').EventPage>;
  queryEvents(
    ctx: RequestContext,
    filter: EventListFilter,
  ): Promise<import('../types/index.js').EventPage>;
  eventSettleWindowMs(windowMs: number): number;
  waitForEvents(
    ctx: RequestContext,
    filter: EventListFilter,
    maxWait: number,
    empty: import('../types/index.js').EventPage,
  ): Promise<import('../types/index.js').EventPage>;
  requeryEvents(
    ctx: RequestContext,
    filter: EventListFilter,
  ): Promise<import('../types/index.js').EventPage>;
  watchEvents(
    ctx: RequestContext,
    opts?: {
      after?: string;
      types?: string[];
      fileId?: string;
      intervalMs?: number;
      signal?: AbortSignal;
    },
  ): AsyncGenerator<import('../types/index.js').FilevoraEvent, void, undefined>;
  recordLifecycleEvent(
    sql: Sql,
    fileId: string,
    ctx: { principal: Principal },
    event: 'file.trashed' | 'file.restored' | 'file.purged',
    extras?: WebhookBodyExtras,
  ): Promise<RecordedEvent>;
  deliverLifecycleEvent(recorded: RecordedEvent | undefined): Promise<void>;
  queueTrashWebhook(
    fileId: string,
    ctx: RequestContext,
    event: 'file.trashed' | 'file.restored' | 'file.purged',
    extras?: WebhookBodyExtras,
  ): Promise<void>;
  checkedWebhook(
    request: WebhookRequest | undefined,
  ): Promise<Record<string, string>>;
  queueWebhook(
    fileId: string,
    ctx: RequestContext,
    event: WebhookEventName,
    payloadExtras?: Record<string, unknown>,
  ): Promise<void>;
}
