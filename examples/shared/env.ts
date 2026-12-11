import { createFiles, type Files, type FilesOptions } from 'filevora/server';

/** Read a required variable or fail with its name. */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required for this recipe.`);
  return value;
}

/**
 * Host configuration from the environment, using the same variables as
 * `examples/node-minimal`. Database, Redis, and S3 are required in production.
 * The defaults point at a local MinIO and a SQLite file so a developer can
 * start the server with only `REDIS_URL` set.
 */
export function optionsFromEnv(overrides: FilesOptions = {}): FilesOptions {
  return {
    env: 'development',
    storage: {
      driver: 's3',
      s3: {
        endpoint:
          process.env.FILES_S3_ENDPOINT ??
          process.env.FILEVORA_S3_ENDPOINT ??
          'http://127.0.0.1:9000',
        region:
          process.env.FILES_S3_REGION ??
          process.env.FILEVORA_S3_REGION ??
          'us-east-1',
        bucket:
          process.env.FILES_S3_BUCKET ??
          process.env.FILEVORA_S3_BUCKET ??
          'filevora',
        accessKeyId:
          process.env.FILES_S3_ACCESS_KEY_ID ??
          process.env.FILEVORA_S3_ACCESS_KEY_ID ??
          'minio',
        secretAccessKey:
          process.env.FILES_S3_SECRET_ACCESS_KEY ??
          process.env.FILEVORA_S3_SECRET_ACCESS_KEY ??
          'minio-secret',
        forcePathStyle: true,
      },
    },
    metadata: {
      url:
        process.env.FILEVORA_DATABASE_URL ??
        process.env.FILEVORA_POSTGRES_URL ??
        'sqlite://./.files/host.sqlite',
    },
    queue: { redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' },
    upload: { chunkBytes: 64 * 1024 },
    ...(process.env.FILES_SIGNING_SECRET
      ? { signingSecret: process.env.FILES_SIGNING_SECRET }
      : {}),
    ...overrides,
  };
}

export function filesFromEnv(overrides: FilesOptions = {}): Files {
  return createFiles(optionsFromEnv(overrides));
}
