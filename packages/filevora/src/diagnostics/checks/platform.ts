import { connect } from 'node:net';
import type { ResolvedConfig } from '../../config/load.js';
import { described, type DoctorCheck } from '../check.js';

export function deliveryCacheCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  const flag = env.FILEVORA_DELIVERY_URL_CACHE_ENABLED?.toLowerCase();
  const disabled =
    flag === '0' || flag === 'false' || flag === 'off' || flag === 'no';
  const redis = Boolean(env.REDIS_URL);
  const active = !disabled && redis;
  return described({
    id: 'delivery-url-cache',
    status: 'pass',
    required: false,
    message: active
      ? 'Delivery URL cache uses Redis under filevora:delivery:.'
      : 'Delivery URL cache is off.',
    code: 'OK',
    explanation: disabled
      ? 'FILEVORA_DELIVERY_URL_CACHE_ENABLED is false. Each delivery request signs URLs again.'
      : 'URL maps are cached until the configured TTL or until the asset changes.',
    fix: 'Set REDIS_URL and leave FILEVORA_DELIVERY_URL_CACHE_ENABLED unset to cache signed URL maps.',
  });
}

export function usageChecks(
  config: ResolvedConfig,
  env: NodeJS.ProcessEnv,
): DoctorCheck[] {
  const ttl = config.usage.cacheTtlSeconds;
  const redis = Boolean(env.REDIS_URL || config.queue.redisUrl);
  const cacheOn = ttl > 0 && redis;
  const checks: DoctorCheck[] = [
    described({
      id: 'usage-cache',
      status: 'pass',
      required: false,
      message: cacheOn
        ? `Usage cache uses Redis under filevora:usage:v2: (TTL ${ttl}s).`
        : ttl === 0
          ? 'Usage cache is disabled (usage.cacheTtlSeconds=0).'
          : 'Usage cache is off until REDIS_URL is set.',
      code: 'OK',
      explanation:
        'GET /usage may cache aggregate reports briefly. Quota enforcement always reads the database.',
      fix: 'Set FILEVORA_USAGE_CACHE_TTL_SECONDS (default 30; 0 disables) and REDIS_URL.',
    }),
  ];
  const defaultQuota = config.defaults.tenantQuotaBytes;
  const quotaSet = typeof defaultQuota === 'number';
  checks.push(
    described({
      id: 'usage-quota',
      status: quotaSet ? 'pass' : 'warn',
      required: false,
      message: quotaSet
        ? `Default tenant quota is ${defaultQuota} bytes (FILEVORA_TENANT_QUOTA_BYTES). Hosts may override per request with policy().tenantQuotaBytes.`
        : 'No default tenant quota is set (FILEVORA_TENANT_QUOTA_BYTES). Per-tenant limits apply only when policy() returns tenantQuotaBytes. Doctor cannot see that callback.',
      code: quotaSet ? 'OK' : 'DOCTOR_QUOTA_UNSET',
      explanation:
        'Quota limits resolve policy first, then defaults.tenantQuotaBytes. null in policy means unlimited.',
      fix: 'Set FILEVORA_TENANT_QUOTA_BYTES and/or return tenantQuotaBytes from the HTTP policy() callback.',
    }),
  );
  return checks;
}

export async function redisCheck(
  config: ResolvedConfig | undefined,
  env: NodeJS.ProcessEnv,
): Promise<DoctorCheck> {
  const url = env.REDIS_URL || config?.queue.redisUrl || '';
  if (!url) {
    return described({
      id: 'redis',
      status: 'fail',
      required: true,
      message: 'REDIS_URL is not set.',
      code: 'DOCTOR_REDIS_UNSET',
      explanation: 'Processing jobs run on BullMQ. A Redis URL is required.',
      fix: 'Set REDIS_URL to a Redis server, for example redis://127.0.0.1:6379.',
    });
  }
  const { Redis } = await import('ioredis');
  const client = new Redis(url, {
    connectTimeout: 800,
    maxRetriesPerRequest: 1,
    lazyConnect: true,
    retryStrategy: () => null,
    enableOfflineQueue: false,
  });
  client.on('error', () => undefined);
  client.on('connect', () => {
    (
      client as unknown as { stream?: { unref?: () => void } }
    ).stream?.unref?.();
  });
  try {
    await withTimeout(client.connect(), 1500);
    const pong = await withTimeout(client.ping(), 1500);
    if (pong !== 'PONG') throw new Error('no pong');
    const { Queue } = await import('bullmq');
    const { processingQueueName, queueScope } =
      await import('../../queue/processing-queue.js');
    const queueConnection = new Redis(url, {
      connectTimeout: 800,
      maxRetriesPerRequest: 1,
      lazyConnect: true,
      retryStrategy: () => null,
      enableOfflineQueue: false,
    });
    queueConnection.on('error', () => undefined);
    queueConnection.on('connect', () => {
      (
        queueConnection as unknown as { stream?: { unref?: () => void } }
      ).stream?.unref?.();
    });
    const queue = new Queue(
      processingQueueName(
        config?.env ?? 'production',
        config ? queueScope(config) : undefined,
      ),
      { connection: queueConnection },
    );
    try {
      await withTimeout(queue.getJobCounts('waiting'), 2000);
    } finally {
      await queue.close().catch(() => undefined);
      queueConnection.disconnect();
    }
    return described({
      id: 'redis',
      status: 'pass',
      required: true,
      message: 'Redis answered and the BullMQ queue is readable.',
      code: 'OK',
      explanation:
        'PING succeeded and the processing queue accepted a status read.',
      fix: 'No change is required.',
    });
  } catch {
    return described({
      id: 'redis',
      status: 'fail',
      required: true,
      message: 'Redis or the BullMQ queue did not answer.',
      code: 'DOCTOR_REDIS_UNREACHABLE',
      explanation:
        'The configured Redis URL did not complete PING and a queue read.',
      fix: 'Start Redis at REDIS_URL and confirm the port is reachable.',
    });
  } finally {
    client.disconnect();
  }
}

export function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error('timeout'));
      },
    );
  });
}

export async function scannerCheck(
  env: NodeJS.ProcessEnv,
): Promise<DoctorCheck> {
  if (env.FILEVORA_MALWARE_SCAN !== 'clamav') {
    return described({
      id: 'scanner',
      status: 'pass',
      required: false,
      message: 'Malware scanning is not configured.',
      code: 'OK',
      explanation:
        'FILEVORA_MALWARE_SCAN is unset, so uploads are not scanned.',
      fix: 'Set FILEVORA_MALWARE_SCAN=clamav when a clamd INSTREAM listener is available.',
    });
  }
  const host = env.FILEVORA_CLAMAV_HOST || '127.0.0.1';
  const port = Number(env.FILEVORA_CLAMAV_PORT || 3310);
  const open = await tcpOpen(host, port);
  return described({
    id: 'scanner',
    status: open ? 'pass' : 'fail',
    required: false,
    message: open
      ? `ClamAV accepts connections at ${host}:${port}.`
      : `ClamAV did not accept a connection at ${host}:${port}.`,
    code: open ? 'OK' : 'DOCTOR_SCANNER_UNREACHABLE',
    explanation: 'The adapter speaks clamd INSTREAM on that host and port.',
    fix: open
      ? 'No change is required.'
      : 'Start clamd and set FILEVORA_CLAMAV_HOST and FILEVORA_CLAMAV_PORT.',
  });
}

function tcpOpen(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(800);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export function signingSecretCheck(config: ResolvedConfig): DoctorCheck {
  const missing =
    config.defaults.visibility !== 'public' &&
    config.signingSecrets.length === 0;
  if (!missing) {
    return described({
      id: 'signing',
      status: 'pass',
      required: false,
      message: 'A signing secret is configured.',
      code: 'OK',
      explanation:
        'FILEVORA_SIGNING_SECRET signs private delivery URLs. The first key signs and every key verifies.',
      fix: 'No change is required.',
    });
  }
  return described({
    id: 'signing',
    status: 'warn',
    required: false,
    message: 'Private delivery has no FILEVORA_SIGNING_SECRET.',
    code: 'DOCTOR_SIGNING_SECRET',
    explanation:
      'The default visibility is private, so downloads need an HMAC secret. Without one, each process invents a key and other processes cannot verify the URLs.',
    fix: 'Set FILEVORA_SIGNING_SECRET to a long random string. During rotation, keep the previous key in the comma-separated list.',
  });
}
