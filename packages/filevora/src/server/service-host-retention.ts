import type { RequestContext } from './request-context.js';

export interface HostRetention {
  retentionSweep(
    opts: { dryRun?: boolean },
    ctx: RequestContext,
  ): Promise<{
    dryRun: boolean;
    archivesExpired: number;
    objectsDeleted: number;
    filesEligible: number;
    bytesEligible: number;
    filesDeleted: number;
    trashPurged: number;
    filesTrashed: number;
    hlsPackagesDeleted?: number;
    items: Array<{ fileId: string; bytes: number; reason: string }>;
    orphans: Array<{ path: string; reason: string }>;
  }>;
  retentionCleanupAll(opts?: { dryRun?: boolean }): Promise<{
    dryRun: boolean;
    archivesExpired: number;
    objectsDeleted: number;
    filesEligible: number;
    bytesEligible: number;
    filesDeleted: number;
    trashPurged: number;
    filesTrashed: number;
    hlsPackagesDeleted?: number;
    items: Array<{ fileId: string; bytes: number; reason: string }>;
    orphans: Array<{ path: string; reason: string }>;
  }>;
  runRetentionCleanup(input: {
    dryRun?: boolean;
    /** When set, only that tenant; omit for every tenant (worker). */
    tenantId?: string;
    actorId: string;
  }): Promise<{
    dryRun: boolean;
    archivesExpired: number;
    objectsDeleted: number;
    filesEligible: number;
    bytesEligible: number;
    filesDeleted: number;
    trashPurged: number;
    filesTrashed: number;
    hlsPackagesDeleted?: number;
    items: Array<{ fileId: string; bytes: number; reason: string }>;
    orphans: Array<{ path: string; reason: string }>;
  }>;
}
