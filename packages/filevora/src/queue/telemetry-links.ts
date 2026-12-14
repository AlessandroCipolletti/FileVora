import {
  optionalRedisUrl,
  processingQueue,
  processingQueueName,
} from './processing-queue.js';

/**
 * Retry links (ADR 0037 D7). When a queued job attempt fails and its span is
 * sampled, the worker stores the span's W3C `traceparent` under
 * `filevora:otel:job:{queue}:{jobId}` for `jobs.failedRetentionDays`. A later
 * `retryJob` reads it and links the new job's span to the failed attempt.
 * One write per failed sampled attempt; a later attempt overwrites the key,
 * so the retry links to the last failure. The TTL removes the key.
 *
 * Only a `traceparent` is stored: no ids beyond the key, no attributes. Both
 * helpers reuse the cached BullMQ queue connection (the worker already holds
 * it for the retention scheduler) and never throw: a missing key, a Redis
 * error, or a slow Redis means "no link".
 *
 * The write is fire-and-forget (`rememberJobTraceLink`): a failed attempt is
 * never delayed by it. `flushJobTraceLinks` lets a stopping worker wait a
 * bounded time for writes still in flight. The read runs on the retry request
 * path and gives up after `READ_TIMEOUT_MS`.
 */

const READ_TIMEOUT_MS = 500;
const WRITE_TIMEOUT_MS = 2500;
const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;

interface LinkTarget {
  env: string;
  redisUrl?: string;
  scope?: string;
}

type QueueClient = Awaited<
  ReturnType<
    Awaited<ReturnType<typeof processingQueue>>['getBackend']
  >['client']
>;

const linkKey = (queueName: string, jobId: string) =>
  `filevora:otel:job:${queueName}:${jobId}`;

/** Writes still in flight, so a stopping worker can wait for them. */
const pending = new Set<Promise<void>>();

async function withClient<T>(
  target: LinkTarget,
  jobId: string,
  timeoutMs: number,
  run: (client: QueueClient, key: string) => Promise<T>,
): Promise<T | undefined> {
  if (!target.redisUrl && !process.env.REDIS_URL) return undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    const queueName = processingQueueName(target.env, target.scope);
    const work = (async () => {
      // Probe first (cached after one success): an unreachable Redis must
      // not leave a BullMQ client retrying forever.
      const url = await optionalRedisUrl(target);
      const queue = await processingQueue(url, queueName);
      return run(await queue.getBackend().client, linkKey(queueName, jobId));
    })();
    // A late rejection after the timeout must not surface as unhandled.
    work.catch(() => undefined);
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
      timer.unref?.();
    });
    return await Promise.race([work, timeout]);
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Remember a failed attempt's span for a later retry link. Best effort. */
export async function writeJobTraceLink(
  target: LinkTarget & { failedRetentionDays?: number },
  jobId: string,
  traceparent: string,
): Promise<void> {
  if (!TRACEPARENT.test(traceparent)) return;
  const ttl = Math.max(
    1,
    Math.floor((target.failedRetentionDays ?? 7) * 86_400),
  );
  await withClient(target, jobId, WRITE_TIMEOUT_MS, (client, key) =>
    client.set(key, traceparent, { EX: ttl }),
  );
}

/**
 * `writeJobTraceLink` without waiting: the job's failure path continues at
 * once. Never throws, never rejects.
 */
export function rememberJobTraceLink(
  target: LinkTarget & { failedRetentionDays?: number },
  jobId: string,
  traceparent: string,
): void {
  const write = writeJobTraceLink(target, jobId, traceparent).catch(
    () => undefined,
  );
  pending.add(write);
  void write.finally(() => pending.delete(write));
}

/** Wait (at most `timeoutMs`) for retry-link writes still in flight. */
export async function flushJobTraceLinks(timeoutMs = 1000): Promise<void> {
  if (pending.size === 0) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.allSettled([...pending]),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
}

/** The failed attempt's `traceparent`, or `undefined`. Never throws. */
export async function readJobTraceLink(
  target: LinkTarget,
  jobId: string,
): Promise<string | undefined> {
  const value = await withClient(
    target,
    jobId,
    READ_TIMEOUT_MS,
    (client, key) => client.get(key),
  );
  return typeof value === 'string' && TRACEPARENT.test(value)
    ? value
    : undefined;
}
