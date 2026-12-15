export interface RetentionInput {
  enabled: boolean;
  maxAgeDays: number | null;
  unusedAfterDays: number | null;
  gracePeriodDays: number;
}

export interface RetentionCandidate {
  fileId: string;
  bytes: number;
  /** max-age / unused → retention policy; trash-expired → purge_after elapsed. */
  reason: 'max-age' | 'unused' | 'trash-expired';
  pinned: boolean;
}

export interface RetentionRow {
  id: string;
  bytes: number;
  pinned: number;
  created_at: string;
  deleted_at: string | null;
  /** Kept for row shape compat; sweeps use trashed_at / purge_after. */
  grace_until: string | null;
  trashed_at: string | null;
  purge_after: string | null;
  trash_reason?: string | null;
  last_touch_at: string | null;
  last_accessed_at?: string | null;
  original_object_key: string | null;
  content_id?: string | null;
  tenant_id?: string;
  owner_id?: string;
  url_salt?: string | null;
}

/**
 * Decide which files a sweep may trash or purge.
 * Pins are skipped for retention max-age/unused. Expired trash is always
 * eligible (even when retention.enabled is false) and ignores pin.
 */
export function planRetention(
  rows: RetentionRow[],
  policy: RetentionInput,
  nowMs: number,
): RetentionCandidate[] {
  const items: RetentionCandidate[] = [];
  for (const row of rows) {
    if (
      !row.deleted_at &&
      row.trashed_at &&
      row.purge_after &&
      Date.parse(row.purge_after) <= nowMs
    ) {
      items.push({
        fileId: row.id,
        bytes: row.bytes,
        reason: 'trash-expired',
        pinned: Boolean(row.pinned),
      });
      continue;
    }
    if (!policy.enabled) continue;
    if (row.pinned) continue;
    if (row.deleted_at) continue;
    if (row.trashed_at) continue;
    if (
      policy.maxAgeDays &&
      Date.parse(row.created_at) + policy.maxAgeDays * 86_400_000 <= nowMs
    ) {
      items.push({
        fileId: row.id,
        bytes: row.bytes,
        reason: 'max-age',
        pinned: false,
      });
      continue;
    }
    const lastRequest =
      row.last_accessed_at || row.last_touch_at || row.created_at;
    if (
      policy.unusedAfterDays &&
      Date.parse(lastRequest) + policy.unusedAfterDays * 86_400_000 <= nowMs
    ) {
      items.push({
        fileId: row.id,
        bytes: row.bytes,
        reason: 'unused',
        pinned: false,
      });
    }
  }
  return items;
}
