import type { CreateFilesOptions } from '../config/load.js';
import { runArchiveJobWithFiles } from './archive-runner.js';
import { runBulkJobWithFiles } from './bulk-runner.js';
import { retentionCleanupWithFiles } from './retention-cleanup.js';
import { runWorker, type WorkerRunOptions } from './run.js';

export type { WorkerRunOptions as WorkerOptions };

/**
 * Poll the durable queue. Importing this module does not start a worker.
 * Pass a config file via `FILEVORA_CONFIG_PATH` or explicit options.
 */
export async function startWorker(
  options: WorkerRunOptions & { config?: CreateFilesOptions } = {},
): Promise<void> {
  await runWorker({
    ...(options.options ? { options: options.options } : {}),
    ...(options.config ? { options: options.config } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.once ? { once: true } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.maxIdleMs !== undefined
      ? { maxIdleMs: options.maxIdleMs }
      : {}),
    retentionCleanup: options.retentionCleanup ?? retentionCleanupWithFiles,
    runBulkJob: options.runBulkJob ?? runBulkJobWithFiles,
    runArchiveJob: options.runArchiveJob ?? runArchiveJobWithFiles,
  });
}

export { ensureEmbeddedWorker } from './supervisor.js';
export { runWorker };
