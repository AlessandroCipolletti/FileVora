import { createHash } from 'node:crypto';
import path from 'node:path';
import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { fail, isFileSdkError } from '../errors/error.js';
import {
  parsePlaceholderJson,
  serializePlaceholder,
} from '../placeholders/store.js';
import type { Placeholder } from '../placeholders/types.js';
import { estimateRemainingMs } from '../progress/estimate.js';
import { currentTelemetry, telemetryFor } from '../telemetry/index.js';
import type { ResolvedTelemetry } from '../telemetry/types.js';
import type { ProcessingJobData } from './job-data.js';

export const PROCESSING_QUEUE = 'filevora-processing';

export type { ProcessingJobData } from './job-data.js';

const queues = new Map<string, Queue<ProcessingJobData>>();

/** Redis URL. Processing always uses BullMQ. */
export async function optionalRedisUrl(input: {
  env: string;
  redisUrl?: string;
}): Promise<string> {
  const configured = input.redisUrl || process.env.REDIS_URL || '';
  if (!configured) {
    throw fail('INVALID_CONFIG', {
      message:
        'REDIS_URL is required. Filevora runs processing jobs on BullMQ.',
    });
  }
  process.env.REDIS_URL = configured;
  await probeRedis(configured);
  return configured;
}

/**
 * Test processes share one Redis. Scope them by the metadata database.
 * Object storage is one bucket, so the bucket name is not unique per test.
 */
export function queueScope(config: {
  env: string;
  database?: { filename?: string; url?: string; schema?: string };
  processing?: { tempDir?: string };
}): string {
  if (config.env === 'test') {
    const database = config.database?.filename || config.database?.url;
    if (database) {
      return config.database?.schema
        ? `${database}#${config.database.schema}`
        : database;
    }
  }
  return config.processing?.tempDir ?? '';
}

/** Test processes share one Redis. Isolate their queues by metadata file. */
export function processingQueueName(env: string, scope?: string): string {
  if (env !== 'test' || !scope) return PROCESSING_QUEUE;
  const key = createHash('sha256')
    .update(path.resolve(scope))
    .digest('hex')
    .slice(0, 20);
  return `fv-${key}`;
}

/** Redis URL. Throws when the URL is missing or unreachable. */
export async function redisUrlFor(input: {
  env: string;
  redisUrl?: string;
}): Promise<string> {
  return optionalRedisUrl(input);
}

const probedRedis = new Set<string>();

function connection(url: string) {
  return { url, maxRetriesPerRequest: null as null };
}

/** Fail before BullMQ opens a client that retries forever and ignores shutdown. */
async function probeRedis(url: string): Promise<void> {
  if (probedRedis.has(url)) return;
  const { Redis } = await import('ioredis');
  const client = new Redis(url, {
    connectTimeout: 1500,
    maxRetriesPerRequest: 1,
    lazyConnect: true,
    retryStrategy: () => null,
    enableOfflineQueue: false,
  });
  client.on('error', () => undefined);
  try {
    await Promise.race([
      client.connect(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), 2000),
      ),
    ]);
    const pong = await client.ping();
    if (pong !== 'PONG') throw new Error('no pong');
    probedRedis.add(url);
  } catch (error) {
    redisDown(error);
  } finally {
    client.disconnect();
  }
}

function redisDown(error: unknown): never {
  if (isFileSdkError(error)) throw error;
  const message =
    error instanceof Error ? error.message : 'Redis did not respond.';
  throw fail('INVALID_CONFIG', {
    message: `Could not reach Redis (${message}). Start the server named by REDIS_URL, or fix that URL. Asset ids stay in the metadata database, not in Redis.`,
  });
}

export async function processingQueue(
  redisUrl: string,
  name = PROCESSING_QUEUE,
): Promise<Queue<ProcessingJobData>> {
  const cacheKey = `${name}|${redisUrl}`;
  const existing = queues.get(cacheKey);
  if (existing) return existing;
  const queue = new Queue<ProcessingJobData>(name, {
    connection: connection(redisUrl),
  });
  queue.on('error', () => undefined);
  queues.set(cacheKey, queue);
  return queue;
}

export interface ProcessingJobHandle {
  id?: string;
  data: ProcessingJobData;
  timestamp: number;
  attemptsMade: number;
  stalledCounter: number;
  opts: { attempts?: number };
  failedReason?: string;
  returnvalue?: unknown;
  getState(): Promise<string>;
  remove(): Promise<void>;
}

export async function enqueueProcessingJob(input: {
  env: string;
  redisUrl?: string;
  id: string;
  fileId: string;
  tenantId: string;
  type: string;
  payload: Record<string, unknown>;
  maxAttempts: number;
  backoffMs: number;
  scope?: string;
  /**
   * Days to keep failed jobs in BullMQ. Default 7.
   * The host DB (`filevora_jobs`) keeps durable history (ADR 0035).
   */
  failedRetentionDays?: number;
  /** Extra span links for the job span (a retry's failed attempt, ADR 0037 D7). */
  links?: Array<Record<string, string>>;
  /**
   * Resolved config whose telemetry handle traces the enqueue (structural, so
   * these declarations never reach the telemetry facade). Defaults to the
   * handle carried by the active context.
   */
  telemetryConfig?: { env: string; telemetry: ResolvedTelemetry };
}): Promise<string> {
  const data: ProcessingJobData = {
    fileId: input.fileId,
    tenantId: input.tenantId,
    type: input.type,
    payload: input.payload,
    schemaVersion: 1,
  };
  const url = await optionalRedisUrl({
    env: input.env,
    redisUrl: input.redisUrl,
  });
  const queueName = processingQueueName(input.env, input.scope);
  const queue = await processingQueue(url, queueName);
  const tel = input.telemetryConfig
    ? telemetryFor(input.telemetryConfig)
    : currentTelemetry();
  // Telemetry off: the job data is exactly the pre-1.5.0 shape.
  if (!tel.active) return addProcessingJob(queue, input, data);
  return tel.span(
    'filevora.job.enqueue',
    () => ({
      'messaging.system': 'bullmq',
      'messaging.operation.type': 'send',
      'messaging.operation.name': 'add',
      'messaging.destination.name': queueName,
      'messaging.message.id': input.id,
      'filevora.job.id': input.id,
      'filevora.job.type': input.type,
      'filevora.file.id': input.fileId,
      'filevora.tenant.id': input.tenantId,
    }),
    (span) => {
      // Only the W3C trace context: never ids, attrs, or payload values.
      const carrier = span.recording ? tel.injectCarrier() : undefined;
      const links = input.links?.length ? input.links : undefined;
      if (carrier || links) {
        data.telemetry = {
          ...(carrier ? { carrier } : {}),
          ...(links ? { links } : {}),
        };
      }
      return addProcessingJob(queue, input, data);
    },
    { kind: 'producer' },
  );
}

async function addProcessingJob(
  queue: Queue<ProcessingJobData>,
  input: {
    id: string;
    type: string;
    maxAttempts: number;
    backoffMs: number;
    failedRetentionDays?: number;
  },
  data: ProcessingJobData,
): Promise<string> {
  let current: Awaited<ReturnType<typeof queue.getJob>>;
  try {
    current = await queue.getJob(input.id);
  } catch (error) {
    redisDown(error);
  }
  if (current) return input.id;
  const failedAgeSeconds = Math.max(
    1,
    Math.floor((input.failedRetentionDays ?? 7) * 86_400),
  );
  try {
    await queue.add(input.type, data, {
      jobId: input.id,
      attempts: input.maxAttempts,
      backoff: { type: 'exponential', delay: input.backoffMs },
      removeOnComplete: { age: 86_400, count: 1000 },
      // Fixed in 1.3.0: previously false forever, so Redis grew without bound.
      removeOnFail: { age: failedAgeSeconds },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message.includes('Job') || message.includes('exists')) return input.id;
    redisDown(error);
  }
  return input.id;
}

export async function readProcessingJob(input: {
  env: string;
  redisUrl?: string;
  id: string;
  scope?: string;
}): Promise<ProcessingJobHandle | undefined> {
  const url = await optionalRedisUrl(input);
  const queue = await processingQueue(
    url,
    processingQueueName(input.env, input.scope),
  );
  const job = await queue.getJob(input.id);
  return job ? bullHandle(job) : undefined;
}

function bullHandle(job: Job<ProcessingJobData>): ProcessingJobHandle {
  return {
    ...(job.id ? { id: job.id } : {}),
    data: job.data,
    timestamp: job.timestamp,
    attemptsMade: job.attemptsMade,
    stalledCounter: job.stalledCounter,
    opts: job.opts,
    ...(job.failedReason ? { failedReason: job.failedReason } : {}),
    returnvalue: job.returnvalue,
    getState: () => job.getState(),
    remove: async () => {
      await job.remove().catch(() => undefined);
    },
  };
}

const LIVE_JOB_STATES = new Set([
  'waiting',
  'active',
  'delayed',
  'prioritized',
  'waiting-children',
]);

/** True while a job with this id is queued or running. A finished job does not count. */
export async function processingJobLive(input: {
  env: string;
  redisUrl?: string;
  id: string;
  scope?: string;
}): Promise<boolean> {
  const job = await readProcessingJob(input);
  if (!job) return false;
  return LIVE_JOB_STATES.has(await job.getState());
}

export async function closeProcessingQueue(input: {
  env: string;
  scope?: string;
}): Promise<void> {
  const url = process.env.REDIS_URL;
  if (!url) return;
  const cacheKey = `${processingQueueName(input.env, input.scope)}|${url}`;
  const queue = queues.get(cacheKey);
  if (!queue) return;
  queues.delete(cacheKey);
  await queue.close();
}

/**
 * Close every cached queue connection in this process. For process-level
 * shutdown only (the `filevora worker` CLI): `runWorker` keeps the cached
 * queue open for in-process callers that share it, and that open Redis
 * socket would keep a finished CLI worker alive.
 */
export async function closeAllProcessingQueues(): Promise<void> {
  const open = [...queues.values()];
  queues.clear();
  await Promise.allSettled(open.map((queue) => queue.close()));
}

export async function removeProcessingJob(input: {
  env: string;
  redisUrl?: string;
  id: string;
  scope?: string;
}): Promise<void> {
  const job = await readProcessingJob(input);
  if (!job) return;
  await job.remove();
}

const progressKey = (fileId: string) => `filevora:progress:${fileId}`;
const runnerKey = (jobId: string) => `filevora:runner:${jobId}`;

/** FFmpeg pid for a queue job. This is worker telemetry, not asset metadata. */
export async function recordRunnerPid(
  jobId: string,
  pid: number | null,
): Promise<void> {
  const url = process.env.REDIS_URL;
  if (!url) return;
  const client = new Redis(url, { maxRetriesPerRequest: null });
  try {
    if (pid === null) await client.del(runnerKey(jobId));
    else await client.set(runnerKey(jobId), String(pid), 'EX', 3600);
  } finally {
    await client.quit();
  }
}

export async function readRunnerPid(jobId: string): Promise<number | null> {
  const url = process.env.REDIS_URL;
  if (!url) return null;
  const client = new Redis(url, { maxRetriesPerRequest: null });
  try {
    const value = await client.get(runnerKey(jobId));
    const pid = value ? Number(value) : Number.NaN;
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } finally {
    await client.quit();
  }
}

/** Stop the FFmpeg child recorded for a job. A missing process is success. */
export async function stopRunner(jobId: string): Promise<void> {
  const pid = await readRunnerPid(jobId);
  if (!pid) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH') throw error;
  }
  await recordRunnerPid(jobId, null);
}

export async function recordProcessingProgress(
  fileId: string,
  ratio: number,
  startedAtMs: number,
  extra: {
    received?: number | null;
    total?: number | null;
    placeholder?: Placeholder | null;
  } = {},
): Promise<void> {
  const bounded = Math.min(1, Math.max(0, ratio));
  const eta = estimateRemainingMs(startedAtMs, bounded, Date.now());
  const url = process.env.REDIS_URL;
  if (!url) return;
  const client = new Redis(url, { maxRetriesPerRequest: null });
  try {
    const fields: Record<string, string> = {
      ratio: String(bounded),
      etaMs: eta === null ? '' : String(eta),
      received: extra.received == null ? '' : String(extra.received),
      total: extra.total == null ? '' : String(extra.total),
    };
    if (extra.placeholder !== undefined) {
      fields.placeholder =
        extra.placeholder === null
          ? ''
          : serializePlaceholder(extra.placeholder);
    }
    await client.hset(progressKey(fileId), fields);
  } finally {
    await client.quit();
  }
}

/** Cache placeholder on the progress key without changing ratio or ETA (best-effort). */
export async function recordProgressPlaceholder(
  fileId: string,
  placeholder: Placeholder | null,
): Promise<void> {
  const url = process.env.REDIS_URL;
  if (!url) return;
  const client = new Redis(url, { maxRetriesPerRequest: null });
  try {
    await client.hset(progressKey(fileId), {
      placeholder:
        placeholder === null ? '' : serializePlaceholder(placeholder),
    });
  } finally {
    await client.quit();
  }
}

export async function readProcessingProgress(fileId: string): Promise<{
  ratio: number | null;
  etaMs: number | null;
  received: number | null;
  total: number | null;
  placeholder?: Placeholder | null;
}> {
  const empty = { ratio: null, etaMs: null, received: null, total: null };
  const url = process.env.REDIS_URL;
  if (!url) return empty;
  const client = new Redis(url, { maxRetriesPerRequest: null });
  try {
    const value = await client.hgetall(progressKey(fileId));
    if (!value.ratio && !value.received && value.placeholder === undefined) {
      return empty;
    }
    const ratio = value.ratio ? Number(value.ratio) : null;
    const eta = value.etaMs ? Number(value.etaMs) : null;
    const received = value.received ? Number(value.received) : null;
    const total = value.total ? Number(value.total) : null;
    const placeholder =
      value.placeholder === undefined
        ? undefined
        : value.placeholder === ''
          ? null
          : parsePlaceholderJson(value.placeholder);
    return {
      ratio: ratio !== null && Number.isFinite(ratio) ? ratio : null,
      etaMs: eta !== null && Number.isFinite(eta) ? eta : null,
      received:
        received !== null && Number.isFinite(received) ? received : null,
      total: total !== null && Number.isFinite(total) ? total : null,
      ...(placeholder !== undefined ? { placeholder } : {}),
    };
  } finally {
    await client.quit();
  }
}

export function startProcessingWorker(input: {
  redisUrl: string;
  queueName?: string;
  concurrency: number;
  lockDurationMs: number;
  processor: (job: Job<ProcessingJobData>) => Promise<Record<string, unknown>>;
}): Worker<ProcessingJobData> {
  const worker = new Worker<ProcessingJobData>(
    input.queueName ?? PROCESSING_QUEUE,
    input.processor,
    {
      connection: connection(input.redisUrl),
      concurrency: input.concurrency,
      lockDuration: input.lockDurationMs,
      stalledInterval: 1000,
      maxStalledCount: 5,
      autorun: false,
    },
  );
  worker.on('error', () => undefined);
  return worker;
}
