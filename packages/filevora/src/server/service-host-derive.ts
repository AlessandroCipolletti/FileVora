import type { RequestContext } from './request-context.js';
import type { Sql } from '../metadata/sqlite.js';
import type { TransformLaunch, TransformRequest } from './service-model.js';

export interface HostDerive {
  mergePdfs(
    assetIds: string[],
    ctx: RequestContext,
    describe?: boolean,
    parentId?: string | null,
  ): Promise<{ fileId: string; jobId: string; sourceFileIds: string[] }>;
  queuePdfMerge(
    assetIds: string[],
    ctx: RequestContext,
    describe?: boolean,
    parentId?: string | null,
  ): Promise<{ fileId: string; jobId: string; sourceFileIds: string[] }>;
  splitPdf(
    assetId: string,
    ranges: number[][],
    ctx: RequestContext,
    describe?: boolean,
    parentId?: string | null,
  ): Promise<{
    sourceFileId: string;
    fileIds: string[];
    jobId: string;
  }>;
  queuePdfSplit(
    assetId: string,
    ranges: number[][],
    ctx: RequestContext,
    describe?: boolean,
    parentId?: string | null,
  ): Promise<{
    sourceFileId: string;
    fileIds: string[];
    jobId: string;
  }>;
  insertQueuedPdf(
    id: string,
    name: string,
    ctx: RequestContext,
    reserveBytes?: number,
    opts?: { sql?: Sql; parentId?: string | null },
  ): Promise<void>;
  transform(
    assetId: string,
    input: TransformRequest,
    ctx: RequestContext,
  ): Promise<TransformLaunch>;
  queueTransform(
    assetId: string,
    input: TransformRequest,
    ctx: RequestContext,
  ): Promise<TransformLaunch>;
  normalize(
    fileId: string,
    input: {
      kind: 'tabular' | 'pdf';
      schema?: {
        columns: Record<string, import('../types/index.js').NormalizeColumn>;
      };
      invalidRows?: 'collect' | 'fail';
      sheet?: string;
    },
    ctx: RequestContext,
  ): Promise<{
    fileId: string;
    schemaVersion: number;
    output: { format: string; variantId: string };
    body: Record<string, unknown>;
  }>;
}
