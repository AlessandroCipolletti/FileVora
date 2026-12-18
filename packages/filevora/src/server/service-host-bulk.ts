import type {
  ArchiveCreateInput,
  ArchiveGrant,
  ArchiveStatusReport,
  BatchFileOpResult,
  BulkInput,
  BulkJobRef,
  BulkResult,
} from '../types/index.js';
import type { OpenedArchiveStream } from '../archive/stream.js';
import type { RequestContext } from './request-context.js';
import { resolveBulkSelection } from '../bulk/selection.js';

export interface HostBulk {
  bulk(input: BulkInput, ctx: RequestContext): Promise<BulkResult | BulkJobRef>;
  getBulk(bulkId: string, ctx: RequestContext): Promise<BulkResult>;
  createArchive(
    input: ArchiveCreateInput & { baseUrl?: string },
    ctx: RequestContext,
  ): Promise<ArchiveGrant>;
  getArchive(
    archiveId: string,
    ctx: RequestContext,
  ): Promise<ArchiveStatusReport>;
  cancelArchive(
    archiveId: string,
    ctx: RequestContext,
  ): Promise<ArchiveStatusReport>;
  openArchiveStream(
    token: string,
    options?: { signal?: AbortSignal },
  ): Promise<OpenedArchiveStream>;
  runBulk(
    input: BulkInput,
    ctx: RequestContext,
  ): Promise<BulkResult | BulkJobRef>;
  bulkSyncPage(
    input: BulkInput,
    ctx: RequestContext,
    selection: Awaited<ReturnType<typeof resolveBulkSelection>>,
    deniedFileIds: ReadonlySet<string>,
    bodyHash: string,
  ): Promise<BulkResult | BulkJobRef>;
  bulkParamsJson(
    input: BulkInput,
    params: Record<string, unknown>,
    extras: {
      bodyHash: string;
      deniedFileIds?: ReadonlySet<string>;
    },
  ): Record<string, unknown>;
  startBulkAsync(
    input: BulkInput,
    ctx: RequestContext,
    selection: Awaited<ReturnType<typeof resolveBulkSelection>>,
    deniedFileIds: ReadonlySet<string>,
    bodyHash: string,
  ): Promise<BulkJobRef>;
  runBatchFileOp(
    fileIds: string[],
    op: (fileId: string) => Promise<unknown>,
  ): Promise<BatchFileOpResult[]>;
}
