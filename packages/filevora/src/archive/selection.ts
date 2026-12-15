import type { ResolvedConfig } from '../config/load.js';
import { fail } from '../errors/error.js';
import { resolveBulkSelection } from '../bulk/selection.js';
import type { ArchiveCreateInput } from '../types/index.js';
import type { BulkListIdsPage } from '../bulk/selection.js';

export async function resolveArchiveSelection(
  input: ArchiveCreateInput,
  options: {
    config: ResolvedConfig;
    listIds: BulkListIdsPage;
  },
) {
  if (
    Array.isArray(input.fileIds) &&
    input.fileIds.length > options.config.archive.maxFiles
  ) {
    throw fail('ARCHIVE_TOO_LARGE', {
      context: {
        maxFiles: options.config.archive.maxFiles,
        received: input.fileIds.length,
      },
    });
  }
  const archiveConfig: ResolvedConfig = {
    ...options.config,
    bulk: {
      ...options.config.bulk,
      maxItems: options.config.archive.maxFiles,
    },
  };
  const bulkInput = {
    operation: 'tags' as const,
    fileIds: input.fileIds,
    filter: input.filter,
    expectedCount: input.expectedCount,
    allowAll: input.allowAll,
  };
  const selection = await resolveBulkSelection(bulkInput, {
    config: archiveConfig,
    listIds: options.listIds,
  });
  if (selection.fileIds.length > options.config.archive.maxFiles) {
    throw fail('ARCHIVE_TOO_LARGE', {
      context: {
        maxFiles: options.config.archive.maxFiles,
        received: selection.fileIds.length,
      },
    });
  }
  return selection;
}
