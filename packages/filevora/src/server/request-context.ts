import type {
  AuthorizeMany,
  FileOperation,
  FileRecord,
  Principal,
  UploadPolicy,
} from '../types/index.js';

export interface RequestContext {
  principal: Principal;
  /** Server policy owner. Ignored when absent. Never taken from the browser body. */
  ownerId?: string;
  /**
   * Server-owned upload limits (mime, size, tenant/owner quota).
   * They narrow the config limits and never widen them. Quota fields:
   * `tenantQuotaBytes` / `ownerQuotaBytes` — `null` unlimited, `undefined` config fallback.
   */
  policy?: UploadPolicy;
  /**
   * Optional per-file authorization for dedup return-existing and disclosure
   * across owners. HTTP adapters should pass the host `authorize` hook.
   */
  authorize?: (input: {
    principal: Principal;
    operation: FileOperation;
    fileId?: string;
    file?: FileRecord | null;
  }) => Promise<boolean>;
  /** Optional batch per-file authorization for bulk/archive (1.8.0). */
  authorizeMany?: AuthorizeMany;
  /** Active bulk run id; copied into per-file audit payloads (1.8.0). */
  bulkId?: string;
}
