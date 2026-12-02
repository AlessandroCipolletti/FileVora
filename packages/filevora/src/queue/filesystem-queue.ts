import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProcessingJobData } from './job-data.js';

/** A describe job stuck in `processing` this long can be claimed again. */
export const DESCRIBE_STALE_MS = 900_000;

export interface FilesystemJob {
  id: string;
  state: 'queued' | 'processing' | 'succeeded' | 'failed' | 'cancelled';
  attempts: number;
  maxAttempts: number;
  runAfter: number;
  backoffMs: number;
  data: ProcessingJobData;
  error: string | null;
  result: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProgressSnapshot {
  ratio: number | null;
  etaMs: number | null;
  received: number | null;
  total: number | null;
}

function jobsDir(root: string): string {
  return path.join(root, '.filevora', 'jobs');
}

function progressDir(root: string): string {
  return path.join(root, '.filevora', 'progress');
}

function runnerDir(root: string): string {
  return path.join(root, '.filevora', 'runner');
}

function safeName(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, '_');
}

async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

function jobPath(root: string, id: string): string {
  return path.join(jobsDir(root), `${safeName(id)}.json`);
}

export async function writeFilesystemJob(
  root: string,
  job: FilesystemJob,
): Promise<void> {
  await ensureDir(jobsDir(root));
  const target = jobPath(root, job.id);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(job));
  await rename(tmp, target);
}

export async function readFilesystemJob(
  root: string,
  id: string,
): Promise<FilesystemJob | null> {
  try {
    const raw = await readFile(jobPath(root, id), 'utf8');
    const job = JSON.parse(raw) as FilesystemJob;
    return job && typeof job.id === 'string' ? job : null;
  } catch {
    return null;
  }
}

export async function enqueueFilesystemJob(input: {
  root: string;
  id: string;
  data: ProcessingJobData;
  maxAttempts: number;
  backoffMs: number;
  now?: number;
}): Promise<string> {
  const existing = await readFilesystemJob(input.root, input.id);
  if (
    existing &&
    existing.state !== 'succeeded' &&
    existing.state !== 'failed'
  ) {
    return input.id;
  }
  const now = input.now ?? Date.now();
  const stamp = new Date(now).toISOString();
  await writeFilesystemJob(input.root, {
    id: input.id,
    state: 'queued',
    attempts: 0,
    maxAttempts: input.maxAttempts,
    runAfter: now,
    backoffMs: input.backoffMs,
    data: input.data,
    error: null,
    result: null,
    createdAt: existing?.createdAt ?? stamp,
    updatedAt: stamp,
  });
  return input.id;
}

function claimable(job: FilesystemJob, now: number): boolean {
  if (job.state === 'queued' && job.runAfter <= now) return true;
  if (job.state !== 'processing' || job.data.type !== 'describe') return false;
  const updated = Date.parse(job.updatedAt);
  return Number.isFinite(updated) && updated < now - DESCRIBE_STALE_MS;
}

/**
 * Claims the next runnable job. Rename is atomic on one filesystem, so two
 * workers cannot take the same file.
 */
export async function reserveFilesystemJob(
  root: string,
  now = Date.now(),
): Promise<FilesystemJob | null> {
  const dir = jobsDir(root);
  await ensureDir(dir);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const claim = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.claim`;
    try {
      await rename(file, claim);
    } catch {
      continue;
    }
    try {
      const job = JSON.parse(await readFile(claim, 'utf8')) as FilesystemJob;
      if (!job || !claimable(job, now)) {
        await rename(claim, file);
        continue;
      }
      job.state = 'processing';
      job.attempts += 1;
      job.updatedAt = new Date(now).toISOString();
      await writeFile(claim, JSON.stringify(job));
      await rename(claim, file);
      return job;
    } catch {
      await rename(claim, file).catch(() => undefined);
    }
  }
  return null;
}

export async function completeFilesystemJob(
  root: string,
  id: string,
  result: Record<string, unknown> | null,
): Promise<void> {
  const job = await readFilesystemJob(root, id);
  if (!job) return;
  job.state = 'succeeded';
  job.result = result;
  job.updatedAt = new Date().toISOString();
  await writeFilesystemJob(root, job);
}

export async function failFilesystemJob(
  root: string,
  id: string,
  error: string,
  retry: boolean,
  now = Date.now(),
): Promise<void> {
  const job = await readFilesystemJob(root, id);
  if (!job) return;
  if (retry && job.attempts < job.maxAttempts) {
    const delay = job.backoffMs * 2 ** Math.max(0, job.attempts - 1);
    job.state = 'queued';
    job.runAfter = now + delay;
  } else {
    job.state = 'failed';
  }
  job.error = error;
  job.updatedAt = new Date(now).toISOString();
  await writeFilesystemJob(root, job);
}

export async function cancelFilesystemJob(
  root: string,
  id: string,
): Promise<void> {
  const job = await readFilesystemJob(root, id);
  if (!job) return;
  job.state = 'cancelled';
  job.updatedAt = new Date().toISOString();
  await writeFilesystemJob(root, job);
}

export async function writeFileProgress(
  root: string,
  fileId: string,
  body: ProgressSnapshot,
): Promise<void> {
  if (!fileId) return;
  await ensureDir(progressDir(root));
  const target = path.join(progressDir(root), `${safeName(fileId)}.json`);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(body));
  await rename(tmp, target);
}

export async function readFileProgress(
  root: string,
  fileId: string,
): Promise<ProgressSnapshot> {
  const empty = { ratio: null, etaMs: null, received: null, total: null };
  if (!fileId) return empty;
  try {
    const decoded = JSON.parse(
      await readFile(
        path.join(progressDir(root), `${safeName(fileId)}.json`),
        'utf8',
      ),
    ) as Partial<ProgressSnapshot>;
    return {
      ratio: numberOrNull(decoded.ratio),
      etaMs: numberOrNull(decoded.etaMs),
      received: numberOrNull(decoded.received),
      total: numberOrNull(decoded.total),
    };
  } catch {
    return empty;
  }
}

export async function writeRunnerPidFile(
  root: string,
  jobId: string,
  pid: number | null,
): Promise<void> {
  if (!jobId) return;
  const target = path.join(runnerDir(root), `${safeName(jobId)}.pid`);
  if (pid === null || pid <= 0) {
    const { unlink } = await import('node:fs/promises');
    await unlink(target).catch(() => undefined);
    return;
  }
  await ensureDir(runnerDir(root));
  await writeFile(target, String(pid));
}

export async function readRunnerPidFile(
  root: string,
  jobId: string,
): Promise<number | null> {
  if (!jobId) return null;
  try {
    const raw = (
      await readFile(
        path.join(runnerDir(root), `${safeName(jobId)}.pid`),
        'utf8',
      )
    ).trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
