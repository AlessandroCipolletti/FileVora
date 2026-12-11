import { createUploadClient } from 'filevora/client';
import { createFilesHandler } from 'filevora/http';
import { createFiles } from 'filevora/server';
import type { FileRecord } from 'filevora/types';
import { runWorker } from 'filevora/worker';

const files = createFiles({
  env: 'test',
  metadata: { filename: './.files/metadata.sqlite' },
  queue: { redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' },
  storage: { driver: 's3', s3: { bucket: 'filevora-test' } },
});
const unused: FileRecord | null = null;
void unused;
void createUploadClient;
void createFilesHandler;
void runWorker;

process.stdout.write(`provider=${files.config.provider}\n`);
await files.close();
process.stdout.write(
  `${JSON.stringify({ ok: true, recipe: 'fixture-app' })}\n`,
);
