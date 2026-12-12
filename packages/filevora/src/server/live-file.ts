import type { TrashedListFilter } from '../types/index.js';

/** Live (not permanently deleted, not in trash). */
export const LIVE_FILE_PREDICATE =
  'deleted_at IS NULL AND trashed_at IS NULL' as const;

/** Present in the library or trash (bytes may still count toward quota). */
export const NOT_TOMBSTONE_PREDICATE = 'deleted_at IS NULL' as const;

/** Soft-deleted into trash (restorable until purge_after). */
export const TRASHED_FILE_PREDICATE =
  'deleted_at IS NULL AND trashed_at IS NOT NULL' as const;

/**
 * SQL fragment for list/search visibility of trash.
 * Semantic search always uses `exclude` via the default list filter.
 */
export function trashVisibilityPredicate(
  trashed: TrashedListFilter = 'exclude',
): string {
  if (trashed === 'include') return NOT_TOMBSTONE_PREDICATE;
  if (trashed === 'only') return TRASHED_FILE_PREDICATE;
  return LIVE_FILE_PREDICATE;
}
