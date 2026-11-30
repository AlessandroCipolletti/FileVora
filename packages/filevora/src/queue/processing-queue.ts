import { createHash } from 'node:crypto';
import path from 'node:path';
import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { fail, isFileSdkError } from '../errors/error.js';
import { estimateRemainingMs } from '../progress/estimate.js';

export const PROCESSING_QUEUE = 'filevora-processing';

export interface ProcessingJobData {
  fileId: string;
  tenantId: string;
  type: string;
  payload: Record<string, unknown>;
  schemaVersion: number;
}

const queues = new Map<string, Queue<ProcessingJobData>>();

/** Test processes share one Redis. Isolate their queues by metadata file. */
export function processingQueueName(env: string, scope?: string): string {
  if (env !== 'test' || !scope) return PROCESSING_QUEUE;
  const key = createHash('sha256')
    .update(path.resolve(scope))
    .digest('hex')
    .slice(0, 20);
  return `fv-${key}`;
}

/** Redis is the processing queue. Asset ids are not stored here as a registry. */
export async function redisUrlFor(input: {
  env: string;
  redisUrl?: string;
}): Promise<string> {
  const configured =
    input.redisUrl ||
    process.env.REDIS_URL ||
    process.env.FILES_REDIS_URL ||
    '';
  if (configured) {
    process.env.REDIS_URL = configured;
    await probeRedis(configured);
    return configured;
  }
  throw fail('INVALID_CONFIG', {
    message:
      input.env === 'test'
        ? 'Set REDIS_URL to run queue tests. processing.mode "sync" and filevora/testing do not need Redis. This package does not start redis-memory-server.'
        : 'Processing jobs use BullMQ. Set REDIS_URL to a Redis server. Asset ids stay in the metadata database, not in Redis.',
  });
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
}): Promise<string> {
  const url = await redisUrlFor({ env: input.env, redisUrl: input.redisUrl });
  const queue = await processingQueue(
    url,
    processingQueueName(input.env, input.scope),
  );
  let current: Awaited<ReturnType<typeof queue.getJob>>;
  try {
    current = await queue.getJob(input.id);
  } catch (error) {
    redisDown(error);
  }
  if (current) return input.id;
  try {
    await queue.add(
      input.type,
      {
        fileId: input.fileId,
        tenantId: input.tenantId,
        type: input.type,
        payload: input.payload,
        schemaVersion: 1,
      },
      {
        jobId: input.id,
        attempts: input.maxAttempts,
        backoff: { type: 'exponential', delay: input.backoffMs },
        removeOnComplete: { age: 86_400, count: 1000 },
        removeOnFail: false,
      },
    );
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
}): Promise<Job<ProcessingJobData> | undefined> {
  const url = await redisUrlFor(input);
  const queue = await processingQueue(
    url,
    processingQueueName(input.env, input.scope),
  );
  return (await queue.getJob(input.id)) ?? undefined;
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
  const url = process.env.REDIS_URL || process.env.FILES_REDIS_URL;
  if (!url) return;
  const cacheKey = `${processingQueueName(input.env, input.scope)}|${url}`;
  const queue = queues.get(cacheKey);
  if (!queue) return;
  queues.delete(cacheKey);
  await queue.close();
}

export async function removeProcessingJob(input: {
  env: string;
  redisUrl?: string;
  id: string;
  scope?: string;
}): Promise<void> {
  const job = await readProcessingJob(input);
  if (!job) return;
  await job.remove().catch(() => undefined);
}

const progressKey = (fileId: string) => `filevora:progress:${fileId}`;
const runnerKey = (jobId: string) => `filevora:runner:${jobId}`;

/** FFmpeg pid for a queue job. This is worker telemetry, not asset metadata. */
export async function recordRunnerPid(
  jobId: string,
  pid: number | null,
): Promise<void> {
  const url = process.env.REDIS_URL || process.env.FILES_REDIS_URL;
  if (!url) return;
  const client = new Redis(url, { maxRetriesPerRequest: null });
  if (pid === null) await client.del(runnerKey(jobId));
  else await client.set(runnerKey(jobId), String(pid), 'EX', 3600);
  await client.quit();
}

export async function readRunnerPid(jobId: string): Promise<number | null> {
  const url = process.env.REDIS_URL || process.env.FILES_REDIS_URL;
  if (!url) return null;
  const client = new Redis(url, { maxRetriesPerRequest: null });
  const value = await client.get(runnerKey(jobId));
  await client.quit();
  const pid = value ? Number(value) : Number.NaN;
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export async function recordProcessingProgress(
  fileId: string,
  ratio: number,
  startedAtMs: number,
): Promise<void> {
  const url = process.env.REDIS_URL || process.env.FILES_REDIS_URL;
  if (!url) return;
  const client = new Redis(url, { maxRetriesPerRequest: null });
  const bounded = Math.min(1, Math.max(0, ratio));
  const eta = estimateRemainingMs(startedAtMs, bounded, Date.now());
  await client.hset(progressKey(fileId), {
    ratio: String(bounded),
    etaMs: eta === null ? '' : String(eta),
  });
  await client.quit();
}

export async function readProcessingProgress(fileId: string): Promise<{
  ratio: number | null;
  etaMs: number | null;
}> {
  const url = process.env.REDIS_URL || process.env.FILES_REDIS_URL;
  if (!url) return { ratio: null, etaMs: null };
  const client = new Redis(url, { maxRetriesPerRequest: null });
  const value = await client.hgetall(progressKey(fileId));
  await client.quit();
  if (!value.ratio) return { ratio: null, etaMs: null };
  const ratio = Number(value.ratio);
  const eta = value.etaMs ? Number(value.etaMs) : null;
  return {
    ratio: Number.isFinite(ratio) ? ratio : null,
    etaMs: eta !== null && Number.isFinite(eta) ? eta : null,
  };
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
    },
  );
  worker.on('error', () => undefined);
  return worker;
}
