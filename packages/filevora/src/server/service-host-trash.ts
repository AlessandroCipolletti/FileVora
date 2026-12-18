import type {
  BatchFileOpResult,
  DeleteFileOptions,
  EmptyTrashOptions,
  EmptyTrashReport,
  FileRecord,
  Principal,
  PurgeExpiredTrashReport,
  PurgeFileResult,
  TrashStatsReport,
} from '../types/index.js';
import type { FileRow } from './service-model.js';
import type { RequestContext } from './request-context.js';

export interface HostTrash {
  purgeFile(
    row: FileRow,
    principal: Principal,
    auditAction?: string,
    details?: Record<string, unknown>,
    opts?: {
      onlyIfTrashed?: boolean;
      /** Sweep path: claim only expired trash (purge_after <= now). */
      requireExpired?: boolean;
      now?: string;
    },
  ): Promise<PurgeFileResult | false>;
  delete(
    fileId: string,
    ctx: RequestContext,
    opts?: DeleteFileOptions,
  ): Promise<PurgeFileResult>;
  deleteFile(
    fileId: string,
    ctx: RequestContext,
    opts?: DeleteFileOptions,
  ): Promise<PurgeFileResult>;
  trash(fileId: string, ctx: RequestContext): Promise<FileRecord>;
  trashFile(fileId: string, ctx: RequestContext): Promise<FileRecord>;
  restore(fileId: string, ctx: RequestContext): Promise<FileRecord>;
  restoreFile(fileId: string, ctx: RequestContext): Promise<FileRecord>;
  purge(fileId: string, ctx: RequestContext): Promise<PurgeFileResult>;
  purgeOne(fileId: string, ctx: RequestContext): Promise<PurgeFileResult>;
  emptyTrash(
    ctx: RequestContext,
    options?: EmptyTrashOptions,
  ): Promise<EmptyTrashReport>;
  purgeTrash(
    ctx: RequestContext,
    options: EmptyTrashOptions,
  ): Promise<EmptyTrashReport>;
  purgeExpiredTrash(
    opts: { dryRun?: boolean },
    ctx: RequestContext,
  ): Promise<PurgeExpiredTrashReport>;
  purgeExpired(
    opts: { dryRun?: boolean },
    ctx: RequestContext,
  ): Promise<PurgeExpiredTrashReport>;
  trashStats(
    ctx: RequestContext,
    opts?: { allTenants?: boolean },
  ): Promise<TrashStatsReport>;
  trashMany(
    fileIds: string[],
    ctx: RequestContext,
  ): Promise<BatchFileOpResult[]>;
  restoreMany(
    fileIds: string[],
    ctx: RequestContext,
  ): Promise<BatchFileOpResult[]>;
  cancelJobsForTrashedFile(row: FileRow, ctx: RequestContext): Promise<void>;
  resumeHlsAfterRestore(row: FileRow, ctx: RequestContext): Promise<boolean>;
  resumeProcessingAfterRestore(
    fileId: string,
    ctx: RequestContext,
  ): Promise<void>;
}
