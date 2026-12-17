import { createHash } from 'node:crypto';
import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ResolvedConfig } from '../config/load.js';
import type { FilesOptions } from '../config/schema.js';
import { nowIso } from '../ids.js';
import { resolveSetupModule } from '../telemetry/setup-loader.js';

const LEASE_ID = 'embedded';

/** Node binary for the processing child (must not inherit Bun or other non-Node hosts). */
function workerChildExecutable(): string {
  const override = process.env.FILEVORA_WORKER_NODE?.trim();
  if (override) return override;
  if (typeof process.versions.bun === 'string') {
    const node = process.env.NODE?.trim();
    if (node) return node;
    return 'node';
  }
  return process.execPath;
}

/** Setup module path for the child: `file:` URLs stay as they are, paths resolve against the parent's cwd. */
function absoluteSetupModule(specifier: string): string {
  return specifier.startsWith('file:') ? specifier : path.resolve(specifier);
}

export function workerConfigOptions(config: ResolvedConfig): FilesOptions {
  return {
    env: config.env,
    runtime: 'long-running',
    singleHostAcknowledged: true,
    ...(config.publicBaseUrl ? { publicBaseUrl: config.publicBaseUrl } : {}),
    ...(config.signingSecret ? { signingSecret: config.signingSecret } : {}),
    ...(config.signingSecrets.length > 0
      ? { signingSecrets: config.signingSecrets }
      : {}),
    database: {
      url: config.database.filename
        ? `sqlite://${path.resolve(config.database.filename)}`
        : config.database.url,
      schema: config.database.schema,
      autoMigrate: config.database.autoMigrate,
    },
    queue: {
      ...(config.queue.redisUrl ? { redisUrl: config.queue.redisUrl } : {}),
      maxAttempts: config.queue.maxAttempts,
      leaseSeconds: config.queue.leaseSeconds,
      timeoutSeconds: config.queue.timeoutSeconds,
      backoffBaseMs: config.queue.backoffBaseMs,
    },
    storage: {
      s3: {
        region: config.storage.s3.region,
        bucket: config.storage.s3.bucket,
        forcePathStyle: config.storage.s3.forcePathStyle,
        ...(config.storage.s3.endpoint
          ? { endpoint: config.storage.s3.endpoint }
          : {}),
        ...(config.storage.s3.accessKeyId
          ? { accessKeyId: config.storage.s3.accessKeyId }
          : {}),
        ...(config.storage.s3.secretAccessKey
          ? { secretAccessKey: config.storage.s3.secretAccessKey }
          : {}),
        ...(config.storage.s3.sessionToken
          ? { sessionToken: config.storage.s3.sessionToken }
          : {}),
      },
    },
    processing: {
      mode: 'worker',
      spawn: 'never',
      concurrency: config.processing.concurrency,
      tempDir: config.processing.tempDir,
      imageMaxPixels: config.processing.imageMaxPixels,
      videoMaxDurationSeconds: config.processing.videoMaxDurationSeconds,
      videoMaxOutputHeight: config.processing.videoMaxOutputHeight,
      ffmpegPath: config.processing.ffmpegPath,
      ffprobePath: config.processing.ffprobePath,
    },
    descriptions: {
      enabled: config.descriptions.enabled,
      ...(config.descriptions.apiKey
        ? { apiKey: config.descriptions.apiKey }
        : {}),
      model: config.descriptions.model,
      videoHeight: config.descriptions.videoHeight,
      retryDelayMs: config.descriptions.retryDelayMs,
      ...(config.descriptions.fetchImpl
        ? { fetchImpl: config.descriptions.fetchImpl }
        : {}),
    },
    search: {
      embeddingModel: config.search.embeddingModel,
      embeddingDimensions: config.search.embeddingDimensions,
      minScore: config.search.minScore,
      maxResults: config.search.maxResults,
    },
    hls: {
      defaultRenditions: config.hls.defaultRenditions,
      segmentSeconds: config.hls.segmentSeconds,
      segmentDelivery: config.hls.segmentDelivery,
      urlTtlSeconds: config.hls.urlTtlSeconds,
      segmentUrlTtlSeconds: config.hls.segmentUrlTtlSeconds,
      bitrates: config.hls.bitrates,
    },
    smartCrop: {
      enabled: config.smartCrop.enabled,
      ratioSet: config.smartCrop.ratioSet,
      minTrim: config.smartCrop.minTrim,
      // The host function stays in this process. JSON for the child cannot carry it.
      detector: config.smartCrop.detector,
      versions: config.smartCrop.versions,
      useDescriptions: config.smartCrop.useDescriptions,
    },
    // Flags only: providers are live objects and never cross the process boundary.
    ...(config.telemetry
      ? {
          telemetry: {
            enabled: config.telemetry.enabled,
            recordIds: config.telemetry.recordIds,
            recordTenant: config.telemetry.recordTenant,
            metricTenantAttribute: config.telemetry.metricTenantAttribute,
            segmentSpans: config.telemetry.segmentSpans,
            propagateWebhooks: config.telemetry.propagateWebhooks,
            ...(config.telemetry.setupModule
              ? {
                  setupModule: absoluteSetupModule(
                    config.telemetry.setupModule,
                  ),
                }
              : {}),
          },
        }
      : {}),
    webhooks: {
      allowLoopback: config.webhooks.allowLoopback,
      ...(config.webhooks.url ? { url: config.webhooks.url } : {}),
      ...(config.webhooks.secret ? { secret: config.webhooks.secret } : {}),
    },
    defaults: {
      maxFileBytes: config.defaults.maxFileBytes,
      allowedMimeTypes: config.defaults.allowedMimeTypes,
      preset: config.defaults.preset,
      thumbnailWidth: config.defaults.thumbnailWidth,
    },
    ...(Object.keys(config.presets).length > 0
      ? { presets: config.presets }
      : {}),
  };
}

/** Options for doctor and health. Keeps storage, including S3, and the real processing mode. */
export function filesOptionsFromResolved(config: ResolvedConfig): FilesOptions {
  const embedded = workerConfigOptions(config);
  return {
    ...embedded,
    runtime: config.runtime,
    processing: {
      mode: config.processing.mode,
      spawn: config.processing.spawn,
      concurrency: config.processing.concurrency,
      tempDir: config.processing.tempDir,
      imageMaxPixels: config.processing.imageMaxPixels,
      videoMaxDurationSeconds: config.processing.videoMaxDurationSeconds,
      videoMaxOutputHeight: config.processing.videoMaxOutputHeight,
      ffmpegPath: config.processing.ffmpegPath,
      ffprobePath: config.processing.ffprobePath,
    },
  };
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Spawn at most one embedded worker for this database. A live pid keeps its lease,
 * including across a second call from a hot reload.
 */
function instanceDir(config: ResolvedConfig): string {
  if (config.database.filename) {
    return path.join(
      path.dirname(path.resolve(config.database.filename)),
      '.filevora',
    );
  }
  const key = createHash('sha256')
    .update(config.database.url)
    .digest('hex')
    .slice(0, 20);
  return path.join(path.resolve(config.processing.tempDir), '.filevora', key);
}

function leasePath(config: ResolvedConfig): string {
  return path.join(instanceDir(config), 'worker-lease.json');
}

export function ensureEmbeddedWorker(config: ResolvedConfig): {
  pid: number;
  child?: ChildProcess;
} {
  if (
    config.processing.mode !== 'worker' ||
    config.processing.spawn !== 'on-demand'
  ) {
    return { pid: 0 };
  }
  const configPath = path.join(
    path.dirname(leasePath(config)),
    'worker-config.json',
  );
  mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  writeFileSync(configPath, JSON.stringify(workerConfigOptions(config)), {
    mode: 0o600,
  });
  chmodSync(configPath, 0o600);
  const existing = readLease(config);
  if (
    existing &&
    pidAlive(existing.pid) &&
    Date.parse(existing.expires_at) > Date.now()
  ) {
    return { pid: existing.pid };
  }
  const childPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'child.js',
  );
  const setup = childSetupModule(config);
  const args = setup ? ['--import', setup, childPath] : [childPath];
  const child = spawn(workerChildExecutable(), args, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      FILEVORA_CONFIG_PATH: configPath,
      FILEVORA_WORKER_CHILD: '1',
    },
    // The IPC channel carries no messages. It closes when this process dies,
    // which tells the child to stop instead of outliving its parent.
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    shell: false,
    windowsHide: true,
  });
  // Do not keep the host alive just for the channel; the child handle
  // behaves as before.
  if (child.channel && typeof child.channel.unref === 'function') {
    child.channel.unref();
  }
  if (setup) warnWhenSetupFails(child);
  const now = nowIso();
  const expires = new Date(
    Date.now() + config.queue.leaseSeconds * 1000,
  ).toISOString();
  writeLease(config, {
    id: LEASE_ID,
    pid: child.pid ?? 0,
    heartbeat_at: now,
    expires_at: expires,
  });
  return { pid: child.pid ?? 0, child };
}

const SETUP_WARNING_CODE = 'FILEVORA_TELEMETRY_SETUP';
const SETUP_FAILURE_WINDOW_MS = 10_000;
const setupWarned = new Set<'missing' | 'exited'>();

function warnSetupOnce(kind: 'missing' | 'exited', message: string): void {
  if (setupWarned.has(kind)) return;
  setupWarned.add(kind);
  process.emitWarning(message, { code: SETUP_WARNING_CODE });
}

/**
 * `file:` URL of the telemetry setup module for the child's `--import`
 * (ADR 0037 D9), resolved against this process's cwd. A module that cannot be
 * resolved never fails the host request: the child starts without it and the
 * host gets one process warning. Paths are never part of the warning.
 */
function childSetupModule(config: ResolvedConfig): string | undefined {
  const telemetry = config.telemetry as ResolvedConfig['telemetry'] | undefined;
  if (!telemetry?.enabled || !telemetry.setupModule) return undefined;
  try {
    return resolveSetupModule(telemetry.setupModule);
  } catch {
    warnSetupOnce(
      'missing',
      'Telemetry setup module could not be loaded for the worker child',
    );
    return undefined;
  }
}

/**
 * A setup module that throws makes `node --import` exit before the worker
 * starts, and the child's stderr is ignored. Tell the host once instead of
 * leaving jobs queued with no clue.
 */
function warnWhenSetupFails(child: ChildProcess): void {
  const started = Date.now();
  child.once('exit', (code) => {
    if (
      code !== null &&
      code !== 0 &&
      Date.now() - started < SETUP_FAILURE_WINDOW_MS
    ) {
      warnSetupOnce(
        'exited',
        `The embedded worker started with a telemetry setup module and exited with code ${code} right after start; check that the setup module loads (node --import <module>) and the worker configuration`,
      );
    }
  });
}

export function heartbeatSupervisor(
  config: ResolvedConfig,
  pid: number,
  leaseSeconds: number,
): void {
  const existing = readLease(config);
  if (!existing || existing.pid !== pid) return;
  const now = nowIso();
  writeLease(config, {
    ...existing,
    heartbeat_at: now,
    expires_at: new Date(Date.now() + leaseSeconds * 1000).toISOString(),
  });
}

function readLease(
  config: ResolvedConfig,
):
  | { id: string; pid: number; heartbeat_at: string; expires_at: string }
  | undefined {
  try {
    return JSON.parse(readFileSync(leasePath(config), 'utf8')) as {
      id: string;
      pid: number;
      heartbeat_at: string;
      expires_at: string;
    };
  } catch {
    return undefined;
  }
}

function writeLease(
  config: ResolvedConfig,
  lease: { id: string; pid: number; heartbeat_at: string; expires_at: string },
): void {
  mkdirSync(path.dirname(leasePath(config)), { recursive: true, mode: 0o700 });
  writeFileSync(leasePath(config), JSON.stringify(lease), { mode: 0o600 });
}
