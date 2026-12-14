import { Redis } from 'ioredis';
import { createId, nowIso } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import type { FilevoraEvent } from '../types/index.js';
import { fail } from '../errors/error.js';
import { currentEventOrigin } from './origin.js';

/** ADR 0035: pollers only see rows older than this settle window. */
export const EVENT_SETTLE_WINDOW_MS = 2_000;

export interface EventRow {
  id: string;
  tenant_id: string;
  file_id: string | null;
  type: string;
  schema_version: number;
  payload_json: string;
  actor: string;
  created_at: string;
}

export interface InsertEventInput {
  id?: string;
  tenantId: string;
  fileId?: string | null;
  type: string;
  schemaVersion?: number;
  payload: Record<string, unknown>;
  actor?: string;
  createdAt?: string;
  /** When set, publish a Redis wake-up for long-poll waiters. */
  redisUrl?: string | null;
}

/** Remove signed URLs and other credential-like fields from a stored payload. */
export function stripUrlsFromPayload(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const clone = structuredClone(payload) as Record<string, unknown>;
  delete clone.url;
  delete clone.secret;
  if (clone.versions && typeof clone.versions === 'object') {
    const versions = clone.versions as Record<string, Record<string, unknown>>;
    for (const entry of Object.values(versions)) {
      if (entry && typeof entry === 'object') delete entry.url;
    }
  }
  if (clone.original && typeof clone.original === 'object') {
    delete (clone.original as Record<string, unknown>).url;
  }
  if (clone.variants && typeof clone.variants === 'object') {
    const variants = clone.variants as Record<string, Record<string, unknown>>;
    for (const entry of Object.values(variants)) {
      if (entry && typeof entry === 'object') delete entry.url;
    }
  }
  return clone;
}

export function projectEventRow(row: EventRow): FilevoraEvent {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payload_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  return {
    id: row.id,
    tenantId: row.tenant_id,
    fileId: row.file_id,
    type: row.type,
    schemaVersion: Number(row.schema_version) || 1,
    payload,
    actor: row.actor || 'system',
    createdAt: row.created_at,
  };
}

export async function insertEventRow(
  sql: Sql,
  input: InsertEventInput,
): Promise<FilevoraEvent> {
  const id = input.id ?? createId('evt');
  const createdAt = input.createdAt ?? nowIso();
  const payload = stripUrlsFromPayload(input.payload);
  // D13: a write made through MCP says so on the stored row (the clone only;
  // webhook bodies are built from the caller's object and stay unchanged).
  const via = currentEventOrigin();
  if (via !== undefined && payload.via === undefined) payload.via = via;
  await sql.run(
    `INSERT INTO filevora_events
      (id, tenant_id, file_id, type, schema_version, payload_json, actor, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.tenantId,
      input.fileId ?? null,
      input.type,
      input.schemaVersion ?? 1,
      JSON.stringify(payload),
      input.actor ?? 'system',
      createdAt,
    ],
  );
  if (input.redisUrl) {
    // Do not await: wake-ups must not hold an open SQL transaction (audit is
    // often written inside one), and a dead Redis must not stall uploads.
    void publishEventWake(input.redisUrl, input.tenantId).catch(
      () => undefined,
    );
  }
  return {
    id,
    tenantId: input.tenantId,
    fileId: input.fileId ?? null,
    type: input.type,
    schemaVersion: input.schemaVersion ?? 1,
    payload,
    actor: input.actor ?? 'system',
    createdAt,
  };
}

export function eventsChannel(tenantId: string): string {
  return `filevora:events:${tenantId}`;
}

export async function publishEventWake(
  redisUrl: string,
  tenantId: string,
): Promise<void> {
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    connectTimeout: 1000,
    lazyConnect: true,
    enableOfflineQueue: false,
  });
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.publish(eventsChannel(tenantId), '1');
  } catch {
    // Wake is best-effort; dead Redis must not fail the writer.
  } finally {
    client.disconnect();
  }
}

export interface ListEventsFilter {
  tenantId: string;
  after?: string;
  types?: string[];
  fileId?: string;
  limit?: number;
  /** Retention days; used to detect expired cursors. */
  retentionDays: number;
  settleWindowMs?: number;
  nowMs?: number;
}

export function encodeEventCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ createdAt, id }), 'utf8').toString(
    'base64url',
  );
}

export function decodeEventCursor(
  cursor: string,
): { createdAt: string; id: string } | null {
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    ) as { createdAt?: unknown; id?: unknown };
    if (
      typeof parsed.createdAt === 'string' &&
      typeof parsed.id === 'string' &&
      parsed.createdAt &&
      parsed.id
    ) {
      return { createdAt: parsed.createdAt, id: parsed.id };
    }
  } catch {
    return null;
  }
  return null;
}

export async function listEventRows(
  sql: Sql,
  filter: ListEventsFilter,
): Promise<{ events: FilevoraEvent[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
  const now = filter.nowMs ?? Date.now();
  const settleMs = filter.settleWindowMs ?? EVENT_SETTLE_WINDOW_MS;
  const settleCutoff = new Date(now - settleMs).toISOString();
  const retentionCutoff = new Date(
    now - filter.retentionDays * 86_400_000,
  ).toISOString();

  if (filter.after) {
    const decoded = decodeEventCursor(filter.after);
    if (!decoded) {
      throw fail('LIST_QUERY_INVALID', {
        message: 'The event cursor is invalid.',
      });
    }
    if (decoded.createdAt < retentionCutoff) {
      throw fail('EVENTS_CURSOR_EXPIRED');
    }
  }

  const params: unknown[] = [filter.tenantId, settleCutoff];
  const clauses = ['tenant_id = ?', 'created_at <= ?'];
  if (filter.fileId) {
    clauses.push('file_id = ?');
    params.push(filter.fileId);
  }
  if (filter.types && filter.types.length > 0) {
    clauses.push(`type IN (${filter.types.map(() => '?').join(', ')})`);
    params.push(...filter.types);
  }
  if (filter.after) {
    const decoded = decodeEventCursor(filter.after)!;
    clauses.push('(created_at > ? OR (created_at = ? AND id > ?))');
    params.push(decoded.createdAt, decoded.createdAt, decoded.id);
  }
  params.push(limit + 1);
  const rows = await sql.all<EventRow>(
    `SELECT * FROM filevora_events
     WHERE ${clauses.join(' AND ')}
     ORDER BY created_at ASC, id ASC
     LIMIT ?`,
    params,
  );
  const page = rows.slice(0, limit);
  const events = page.map(projectEventRow);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > limit && last
      ? encodeEventCursor(last.created_at, last.id)
      : null;
  return { events, nextCursor };
}

/** Wait until a wake arrives or the timeout elapses. */
export async function waitForEventWake(input: {
  redisUrl: string;
  tenantId: string;
  waitMs: number;
  signal?: AbortSignal;
}): Promise<boolean> {
  if (input.waitMs <= 0) return false;
  const subscriber = new Redis(input.redisUrl, { maxRetriesPerRequest: null });
  try {
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (woke: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', onAbort);
        subscriber
          .unsubscribe(eventsChannel(input.tenantId))
          .catch(() => undefined);
        resolve(woke);
      };
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(false), input.waitMs);
      input.signal?.addEventListener('abort', onAbort, { once: true });
      subscriber
        .subscribe(eventsChannel(input.tenantId))
        .then(() => {
          subscriber.on('message', () => done(true));
        })
        .catch(() => done(false));
    });
  } finally {
    await subscriber.quit().catch(() => undefined);
  }
}
