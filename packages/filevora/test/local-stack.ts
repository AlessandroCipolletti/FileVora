import path from 'node:path';
import type { FilesOptions } from '../dist/config/schema.js';
import { createFiles, type Files } from '../dist/server/index.js';
import { startS3Emulator } from '../dist/storage/s3-emulator.js';

const DEFAULT_SECRET = 'test-secret-value';

export const TEST_REDIS_URL =
  process.env.REDIS_URL ||
  process.env.FILES_REDIS_URL ||
  'redis://127.0.0.1:6379';

export const TEST_SIGNING_SECRETS = ['test-signing-secret-value'];

export function s3StorageFromEmulator(
  emulatorUrl: string,
  bucket = 'filevora-test',
  secretAccessKey = DEFAULT_SECRET,
): NonNullable<FilesOptions['storage']> {
  return {
    driver: 's3',
    s3: {
      endpoint: emulatorUrl,
      bucket,
      region: 'us-east-1',
      accessKeyId: 'test',
      secretAccessKey,
      forcePathStyle: true,
    },
  };
}

export function storedSqliteMetadata(
  dir: string,
  filename = 'meta.sqlite',
): NonNullable<FilesOptions['metadata']> {
  return {
    mode: 'stored',
    filename: path.join(dir, filename),
  };
}

/** Options for in-process tests: SQLite metadata, S3 emulator URL, Redis, sync by default. */
export function baseTestFilesOptions(
  dir: string,
  emulatorUrl: string,
  overrides: FilesOptions = {},
): FilesOptions {
  const bucket = overrides.storage?.s3?.bucket ?? 'filevora-test';
  const secret = overrides.storage?.s3?.secretAccessKey ?? DEFAULT_SECRET;
  const processingMode = overrides.processing?.mode;
  return {
    env: 'test',
    upload: { chunkBytes: 64 * 1024 },
    signingSecrets: TEST_SIGNING_SECRETS,
    queue: { redisUrl: TEST_REDIS_URL, ...overrides.queue },
    ...overrides,
    storage: s3StorageFromEmulator(emulatorUrl, bucket, secret),
    metadata: {
      ...storedSqliteMetadata(dir, 'meta.sqlite'),
      ...overrides.metadata,
      mode: 'stored',
    },
    processing: {
      spawn: 'never',
      ...overrides.processing,
      mode:
        processingMode === 'worker' ||
        processingMode === 'distributed' ||
        processingMode === 'inline'
          ? processingMode
          : 'sync',
    },
  };
}

export type LocalStack = {
  files: Files;
  emulatorUrl: string;
  closeEmulator: () => Promise<void>;
};

export async function startLocalStack(
  dir: string,
  overrides: FilesOptions = {},
): Promise<LocalStack> {
  const bucket = overrides.storage?.s3?.bucket ?? 'filevora-test';
  const secret = overrides.storage?.s3?.secretAccessKey ?? DEFAULT_SECRET;
  const emulator = await startS3Emulator({ bucket, secret });
  const files = createFiles(baseTestFilesOptions(dir, emulator.url, overrides));
  return {
    files,
    emulatorUrl: emulator.url,
    closeEmulator: () => emulator.close(),
  };
}

export function reopenLocalFiles(
  dir: string,
  emulatorUrl: string,
  overrides: FilesOptions = {},
): Files {
  return createFiles(baseTestFilesOptions(dir, emulatorUrl, overrides));
}
