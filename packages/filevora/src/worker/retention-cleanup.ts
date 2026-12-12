import type { ResolvedConfig } from '../config/load.js';
import { FileService } from '../server/service.js';

/**
 * Worker entrypoints pass this into runWorker so retention jobs call
 * purgeFile (audit) without a static service ↔ worker import cycle.
 */
export async function retentionCleanupWithFiles(
  config: ResolvedConfig,
  opts: { dryRun?: boolean } = {},
) {
  const files = new FileService(config);
  try {
    return await files.retentionCleanupAll(opts);
  } finally {
    await files.close();
  }
}
