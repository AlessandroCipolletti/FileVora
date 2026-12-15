import { tenantPath } from '../ids.js';

/** Temporary prepared archive object under the tenant prefix (ADR 0040). */
export function preparedArchiveObjectKey(
  tenantId: string,
  archiveId: string,
): string {
  return `${tenantPath(tenantId)}/archives/${archiveId}.zip`;
}
