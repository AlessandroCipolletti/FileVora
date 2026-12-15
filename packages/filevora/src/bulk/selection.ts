import type { ResolvedConfig } from '../config/load.js';
import { fail } from '../errors/error.js';
import { nowIso } from '../ids.js';
import { parseListQuery, type ListQueryInput } from '../server/list-query.js';
import type { BulkInput, BulkListFilter } from '../types/index.js';

export interface BulkResolvedSelection {
  fileIds: string[];
  snapshotAt: string;
  selection: {
    kind: 'fileIds' | 'filter';
    fileIds?: string[];
    filter?: BulkListFilter;
  };
}

const LIST_PAGE_SIZE = 100;
const IGNORED_BROAD_KEYS = new Set(['limit', 'cursor', 'sort', 'order']);

export function isBroadBulkFilter(filter: BulkListFilter): boolean {
  for (const [key, raw] of Object.entries(filter) as Array<
    [keyof BulkListFilter, unknown]
  >) {
    if (raw === undefined || raw === null || raw === '') continue;
    if (key === 'favorited') {
      if (raw !== true) continue;
      return false;
    }
    if (key === 'includeHidden') {
      if (raw !== true) continue;
      return false;
    }
    if (IGNORED_BROAD_KEYS.has(key)) continue;
    if (key === 'trashed') {
      const value = String(raw).toLowerCase();
      if (value === 'exclude' || value === '') continue;
    }
    return false;
  }
  return true;
}

function dedupeFileIds(fileIds: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of fileIds) {
    if (typeof id !== 'string' || !id) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export type BulkListIdsPage = (
  query: ListQueryInput,
) => Promise<{ fileIds: string[]; nextCursor: string | null }>;

async function listAllIdsForFilter(
  filter: BulkListFilter,
  listIds: BulkListIdsPage,
): Promise<string[]> {
  const collected: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await listIds({
      ...filter,
      limit: LIST_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    collected.push(...page.fileIds);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return [...new Set(collected)].sort((a, b) => a.localeCompare(b));
}

export async function resolveBulkSelection(
  input: BulkInput,
  options: {
    config: ResolvedConfig;
    listIds: BulkListIdsPage;
  },
): Promise<BulkResolvedSelection> {
  const hasIds = Array.isArray(input.fileIds) && input.fileIds.length > 0;
  const hasFilter = input.filter !== undefined && input.filter !== null;
  if (hasIds && hasFilter) {
    throw fail('INVALID_CONFIG', {
      message: 'Bulk selection must use fileIds or filter, not both.',
    });
  }
  if (!hasIds && !hasFilter) {
    throw fail('INVALID_CONFIG', {
      message: 'Bulk selection requires fileIds or filter.',
    });
  }

  const snapshotAt = nowIso();
  if (hasIds) {
    const fileIds = dedupeFileIds(input.fileIds ?? []);
    if (fileIds.length === 0) {
      throw fail('INVALID_CONFIG', {
        message: 'Bulk fileIds must include at least one id.',
      });
    }
    const max = options.config.bulk.maxItems;
    if (fileIds.length > max) {
      throw fail('BULK_TOO_LARGE', {
        context: { maxItems: max, received: fileIds.length },
      });
    }
    return {
      fileIds,
      snapshotAt,
      selection: { kind: 'fileIds', fileIds },
    };
  }

  const filter = input.filter as BulkListFilter;
  parseListQuery(filter, options.config);
  if (isBroadBulkFilter(filter) && input.allowAll !== true) {
    throw fail('INVALID_CONFIG', {
      message:
        'A broad bulk filter requires allowAll: true. Re-list files and pass expectedCount.',
    });
  }
  if (
    input.expectedCount === undefined ||
    !Number.isInteger(input.expectedCount)
  ) {
    throw fail('INVALID_CONFIG', {
      message: 'Filter bulk selections require expectedCount (exact match).',
    });
  }

  const fileIds = await listAllIdsForFilter(filter, options.listIds);
  if (fileIds.length > options.config.bulk.maxItems) {
    throw fail('BULK_TOO_LARGE', {
      context: {
        maxItems: options.config.bulk.maxItems,
        received: fileIds.length,
      },
    });
  }
  if (fileIds.length !== input.expectedCount) {
    throw fail('BULK_SELECTION_CHANGED', {
      context: {
        expectedCount: input.expectedCount,
        actualCount: fileIds.length,
      },
    });
  }

  return {
    fileIds,
    snapshotAt,
    selection: { kind: 'filter', filter },
  };
}
