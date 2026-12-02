import { createHash } from 'node:crypto';
import path from 'node:path';
import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { fail, isFileSdkError } from '../errors/error.js';
import { estimateRemainingMs } from '../progress/estimate.js';
import type { ProcessingJobData } from './job-data.js';
import {
  cancelFilesystemJob,
  DESCRIBE_STALE_MS,
  enqueueFilesystemJob,
  readFileProgress,
  readFilesystemJob,
  readRunnerPidFile,
  writeFileProgress,
  writeRunnerPidFile,
  type FilesystemJob,
} from './filesystem-queue.js';

export const PROCESSING_QUEUE = 'filevora-processing';

export type { ProcessingJobData } from './job-data.js';

const queues = new Map<string, Queue<ProcessingJobData>>();
let queueRoot: string | undefined;

/** Remember the storage root so progress and runner PIDs can live on disk. */
export function bindProcessingQueueRoot(root: string): void {
  queueRoot = path.resolve(root);
}

export function processingQueueRoot(scope?: string): string {
  return path.resolve(
    scope || queueRoot || process.env.FILES_STORAGE_ROOT || './.files/objects',
  );
}

/** Redis when a URL is configured. Otherwise the filesystem queue is used. */
export async function optionalRedisUrl(input: {
  env: string;
  redisUrl?: string;
}): Promise<string | null> {
  const configured =
    input.redisUrl ||
    process.env.REDIS_URL ||
    process.env.FILES_REDIS_URL ||
    '';
  if (!configured) return null;
  process.env.REDIS_URL = configured;
  await probeRedis(configured);
  return configured;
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

/** Redis URL when one is configured. Throws only when a URL is set but unreachable. */
export async function redisUrlFor(input: {
  env: string;
  redisUrl?: string;
}): Promise<string> {
  const url = await optionalRedisUrl(input);
  if (url) return url;
  throw fail('INVALID_CONFIG', {
    message:
      input.env === 'test'
        ? 'Set REDIS_URL to run BullMQ queue tests. Without REDIS_URL the worker uses the filesystem queue under the storage root.'
        : 'Set REDIS_URL to use BullMQ. Without it, processing jobs use the filesystem queue under the storage root. Asset ids stay in the metadata database.',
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
  if (!url) {
    return enqueueFilesystemJob({
      root: processingQueueRoot(input.scope),
      id: input.id,
      data,
      maxAttempts: input.maxAttempts,
      backoffMs: input.backoffMs,
    });
  }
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
    await queue.add(input.type, data, {
      jobId: input.id,
      attempts: input.maxAttempts,
      backoff: { type: 'exponential', delay: input.backoffMs },
      removeOnComplete: { age: 86_400, count: 1000 },
      removeOnFail: false,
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
  if (!url) {
    const job = await readFilesystemJob(
      processingQueueRoot(input.scope),
      input.id,
    );
    return job
      ? filesystemHandle(job, processingQueueRoot(input.scope))
      : undefined;
  }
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

function filesystemHandle(
  job: FilesystemJob,
  root: string,
): ProcessingJobHandle {
  const state =
    job.state === 'processing'
      ? 'active'
      : job.state === 'succeeded'
        ? 'completed'
        : job.state === 'failed'
          ? 'failed'
          : job.state === 'cancelled'
            ? 'cancelled'
            : 'waiting';
  return {
    id: job.id,
    data: job.data,
    timestamp: Date.parse(job.createdAt) || Date.now(),
    attemptsMade: Math.max(
      0,
      job.attempts - (job.state === 'processing' ? 1 : 0),
    ),
    stalledCounter: 0,
    opts: { attempts: job.maxAttempts },
    ...(job.error ? { failedReason: job.error } : {}),
    returnvalue: job.result,
    getState: async () => state,
    remove: () => cancelFilesystemJob(root, job.id),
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
  const url = await optionalRedisUrl(input);
  if (!url) {
    const job = await readFilesystemJob(
      processingQueueRoot(input.scope),
      input.id,
    );
    if (!job) return false;
    if (job.state === 'queued') return true;
    if (job.state !== 'processing') return false;
    if (job.data.type !== 'describe') return true;
    const updated = Date.parse(job.updatedAt);
    return (
      Number.isFinite(updated) && updated >= Date.now() - DESCRIBE_STALE_MS
    );
  }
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
  await job.remove();
}

const progressKey = (fileId: string) => `filevora:progress:${fileId}`;
const runnerKey = (jobId: string) => `filevora:runner:${jobId}`;

/** FFmpeg pid for a queue job. This is worker telemetry, not asset metadata. */
export async function recordRunnerPid(
  jobId: string,
  pid: number | null,
): Promise<void> {
  const url = process.env.REDIS_URL || process.env.FILES_REDIS_URL;
  if (!url) {
    await writeRunnerPidFile(processingQueueRoot(), jobId, pid);
    return;
  }
  const client = new Redis(url, { maxRetriesPerRequest: null });
  try {
    if (pid === null) await client.del(runnerKey(jobId));
    else await client.set(runnerKey(jobId), String(pid), 'EX', 3600);
  } finally {
    await client.quit();
  }
}

export async function readRunnerPid(jobId: string): Promise<number | null> {
  const url = process.env.REDIS_URL || process.env.FILES_REDIS_URL;
  if (!url) return readRunnerPidFile(processingQueueRoot(), jobId);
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
  extra: { received?: number | null; total?: number | null } = {},
): Promise<void> {
  const bounded = Math.min(1, Math.max(0, ratio));
  const eta = estimateRemainingMs(startedAtMs, bounded, Date.now());
  const url = process.env.REDIS_URL || process.env.FILES_REDIS_URL;
  if (!url) {
    await writeFileProgress(processingQueueRoot(), fileId, {
      ratio: bounded,
      etaMs: eta,
      received: extra.received ?? null,
      total: extra.total ?? null,
    });
    return;
  }
  const client = new Redis(url, { maxRetriesPerRequest: null });
  try {
    await client.hset(progressKey(fileId), {
      ratio: String(bounded),
      etaMs: eta === null ? '' : String(eta),
      received: extra.received == null ? '' : String(extra.received),
      total: extra.total == null ? '' : String(extra.total),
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
}> {
  const empty = { ratio: null, etaMs: null, received: null, total: null };
  const url = process.env.REDIS_URL || process.env.FILES_REDIS_URL;
  if (!url) return readFileProgress(processingQueueRoot(), fileId);
  const client = new Redis(url, { maxRetriesPerRequest: null });
  try {
    const value = await client.hgetall(progressKey(fileId));
    if (!value.ratio && !value.received) return empty;
    const ratio = value.ratio ? Number(value.ratio) : null;
    const eta = value.etaMs ? Number(value.etaMs) : null;
    const received = value.received ? Number(value.received) : null;
    const total = value.total ? Number(value.total) : null;
    return {
      ratio: ratio !== null && Number.isFinite(ratio) ? ratio : null,
      etaMs: eta !== null && Number.isFinite(eta) ? eta : null,
      received:
        received !== null && Number.isFinite(received) ? received : null,
      total: total !== null && Number.isFinite(total) ? total : null,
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
    },
  );
  worker.on('error', () => undefined);
  return worker;
}
