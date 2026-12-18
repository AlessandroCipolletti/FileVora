import type { ArchiveStreamLimiter } from '../archive/stream-limit.js';
import type { AttrInput } from '../telemetry/index.js';
import type {
  DedupMode,
  Principal,
  StorageDriver,
  Visibility,
} from '../types/index.js';
import type { FileRow, QuotaMetricMode } from './service-model.js';
import type { RequestContext } from './request-context.js';
import type { ResolvedQuota } from './quota.js';
import type { Sql } from '../metadata/sqlite.js';

export interface HostCore {
  knownPreset(name: unknown): string | undefined;
  traced<T>(
    ctx: RequestContext | undefined,
    op: string,
    attrs: AttrInput | (() => AttrInput),
    fn: () => Promise<T>,
  ): Promise<T>;
  countTrash(
    operation: 'trash' | 'restore' | 'purge' | 'empty',
    reason: 'user' | 'retention' | 'expired',
    files: number,
    tenantId: string | undefined,
  ): void;
  db(): Promise<Sql>;
  ensureStorage(): void;
  signingKeys(): string[];
  archiveLimiter(): ArchiveStreamLimiter;
  freshSalt(): string;
  secretFor(): string;
  locateOriginal(
    assetId: string,
    ctx: RequestContext,
  ): Promise<{ row: FileRow | null; key: string }>;
  driver(): Promise<StorageDriver>;
  deleteAssetObjects(
    tenantId: string,
    assetId: string,
    originalKey: string | null,
    contentId: string | null,
  ): Promise<{ bytesFreed: number }>;
  deleteIfUnshared(key: string | null | undefined): Promise<void>;
  deleteUploadParts(storage: StorageDriver, keys: string[]): Promise<void>;
  close(): Promise<void>;
  s3(): Promise<StorageDriver>;
  audit(
    sql: Sql,
    principal: Principal,
    fileId: string,
    action: string,
    details: Record<string, unknown>,
  ): Promise<void>;
  parentForNewFile(
    sql: Sql,
    ctx: RequestContext,
    parentId: string | null | undefined,
  ): Promise<string | null>;
  maxFileBytesFor(ctx: RequestContext): number;
  presetName(ctx: RequestContext, requested: string | undefined): string;
  wantsDescribe(ctx: RequestContext, requested: boolean | undefined): boolean;
  contentPath(
    assetId: string,
    version: string,
    salt: string,
    exp: number,
    download?: string,
    ip?: string,
    disposition?: 'inline' | 'attachment',
  ): string;
  touchAccess(assetId: string): Promise<void>;
  assertRange(start: number, end: number, total: number): void;
  resolvedQuota(ctx: RequestContext): ResolvedQuota;
  bumpUsageCache(tenantId: string): Promise<void>;
  quotaOwnerId(ctx: RequestContext, explicit?: string): string;
  assertQuota(
    ctx: RequestContext,
    incoming: number,
    opts?: {
      excludeFileId?: string;
      ownerId?: string;
      sql?: Sql;
      /** `filevora.upload.mode` of a rejection (telemetry only). */
      mode?: QuotaMetricMode;
    },
  ): Promise<void>;
  shouldSkipQuotaForReturnExisting(
    ctx: RequestContext,
    sql: Sql,
    input: {
      fileId: string;
      ownerId: string;
      checksum: string;
      bytes: number;
      detectedMime: string;
      onDuplicate?: DedupMode;
    },
  ): Promise<boolean>;
  resolveVisibility(requested: Visibility | undefined): Visibility;
}
