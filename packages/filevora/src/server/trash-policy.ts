import { fail } from '../errors/error.js';
import type { UploadPolicy } from '../types/index.js';

/**
 * `FILEVORA_TRASH_ENABLED` when the request omits `trashEnabled`.
 * A boolean on the policy replaces the process flag for this request only.
 */
export function trashEnabledFor(
  policy: UploadPolicy | undefined,
  configEnabled: boolean,
): boolean {
  if (typeof policy?.trashEnabled === 'boolean') return policy.trashEnabled;
  return configEnabled;
}

/** Present and outside 1–3650 is `INVALID_CONFIG`. Absent uses the process default. */
export function assertTrashRetentionDays(
  policy: UploadPolicy | undefined,
): void {
  if (policy?.trashRetentionDays === undefined) return;
  const days = policy.trashRetentionDays;
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    throw fail('INVALID_CONFIG', {
      message: 'trashRetentionDays must be an integer from 1 to 3650.',
    });
  }
}

export function trashRetentionDaysFor(
  policy: UploadPolicy | undefined,
  configDays: number,
): number {
  assertTrashRetentionDays(policy);
  if (policy?.trashRetentionDays !== undefined)
    return policy.trashRetentionDays;
  return configDays;
}

/**
 * Explicit trash, restore, and empty-trash.
 * Omitted `trashEnabled` keeps those routes available.
 * `false` refuses them and writes nothing.
 */
export function assertExplicitTrashAllowed(
  policy: UploadPolicy | undefined,
): void {
  if (policy?.trashEnabled === false) throw fail('TRASH_DISABLED');
}
