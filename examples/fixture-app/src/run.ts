import { createUploadClient } from 'filevora/client';
import { createFilesHandler } from 'filevora/http';
import { createFiles } from 'filevora/server';
import type { FileRecord } from 'filevora/types';
import { runWorker } from 'filevora/worker';

const files = createFiles({
  env: 'test',
  database: { url: 'sqlite://./.files/metadata.sqlite' },
  queue: { redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' },
  storage: { s3: { bucket: 'filevora-test' } },
});
const unused: FileRecord | null = null;
void unused;
void createUploadClient;
void createFilesHandler;
void runWorker;

process.stdout.write(`driver=${files.config.database.driver}\n`);
await files.close();
process.stdout.write(
  `${JSON.stringify({ ok: true, recipe: 'fixture-app' })}\n`,
);
