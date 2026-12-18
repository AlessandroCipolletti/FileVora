import type {
  DuplicateReportGroup,
  DuplicateReportOptions,
  FileRecord,
  GetFileOptions,
  GetUsageOptions,
  Page,
  SemanticSearchFilesInput,
  SemanticSearchFilesPage,
  UsageReport,
} from '../types/index.js';
import type { FileRow } from './service-model.js';
import type { RequestContext } from './request-context.js';
import type { Sql } from '../metadata/sqlite.js';
import { type ListQueryInput, parseListQuery } from './list-query.js';

export interface HostRead {
  get(
    fileId: string,
    ctx: RequestContext,
    opts?: GetFileOptions & { detailed?: boolean },
  ): Promise<FileRecord>;
  readFile(
    fileId: string,
    ctx: RequestContext,
    opts?: GetFileOptions & { detailed?: boolean },
  ): Promise<FileRecord>;
  attachPlaceholders(
    sql: Sql,
    records: FileRecord[],
    contentIds: Array<string | null | undefined>,
  ): Promise<void>;
  getMany(
    assetIds: string[],
    ctx: RequestContext,
    opts?: GetFileOptions,
  ): Promise<FileRecord[]>;
  readMany(
    assetIds: string[],
    ctx: RequestContext,
    opts?: GetFileOptions,
  ): Promise<FileRecord[]>;
  listFileIds(
    query: { limit?: number; cursor?: string },
    ctx: RequestContext,
  ): Promise<{ fileIds: string[]; nextCursor: string | null }>;
  list(query: ListQueryInput, ctx: RequestContext): Promise<Page<FileRecord>>;
  findDuplicates(fileId: string, ctx: RequestContext): Promise<FileRecord[]>;
  findDuplicatesPage(
    fileId: string,
    ctx: RequestContext,
  ): Promise<FileRecord[]>;
  duplicateReport(
    ctx: RequestContext,
    options?: DuplicateReportOptions,
  ): Promise<Page<DuplicateReportGroup>>;
  duplicateReportPage(
    ctx: RequestContext,
    options: DuplicateReportOptions,
  ): Promise<Page<DuplicateReportGroup>>;
  listPage(
    query: ListQueryInput,
    ctx: RequestContext,
  ): Promise<Page<FileRecord>>;
  semanticSearch(
    input: SemanticSearchFilesInput,
    ctx: RequestContext,
  ): Promise<SemanticSearchFilesPage>;
  searchSemantic(
    input: SemanticSearchFilesInput,
    ctx: RequestContext,
  ): Promise<SemanticSearchFilesPage>;
  listStored(
    query: ReturnType<typeof parseListQuery>,
    ctx: RequestContext,
  ): Promise<FileRow[]>;
  getUsage(
    ctx: RequestContext,
    options?: GetUsageOptions,
  ): Promise<UsageReport>;
  readUsage(
    ctx: RequestContext,
    options: GetUsageOptions,
    recordCacheHit?: boolean,
  ): Promise<UsageReport>;
  getUsageAll(
    ctx: RequestContext,
    opts?: { limit?: number; cursor?: string; fresh?: boolean },
  ): Promise<{
    items: UsageReport[];
    nextCursor: string | null;
  }>;
  readUsageAll(
    ctx: RequestContext,
    opts: { limit?: number; cursor?: string; fresh?: boolean },
  ): Promise<{
    items: UsageReport[];
    nextCursor: string | null;
  }>;
}
