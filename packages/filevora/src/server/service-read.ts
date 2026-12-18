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
import type { RequestContext } from './request-context.js';
import type { ServiceHandle } from './service-runtime.js';
import type { Sql } from '../metadata/sqlite.js';
import {
  CURSOR_MISMATCH_MESSAGE,
  decodeSearchCursor,
  encodeSearchCursor,
  microsToScore,
} from '../search/cursor.js';
import { DESCRIPTION_KEY_MESSAGE } from '../descriptions/messages.js';
import { LIVE_FILE_PREDICATE, NOT_TOMBSTONE_PREDICATE } from './live-file.js';
import { QueryVectorCache } from '../search/query-cache.js';
import {
  applyPlaceholdersToRecords,
  loadPlaceholdersByContentIds,
} from '../placeholders/store.js';
import { assetStarSelect } from '../metadata/focus-column.js';
import { attachTags, loadVariants, mapFile } from './service-helpers.js';
import { canReadFile } from './dedup.js';
import { computeUsageReport, listUsageTenantIds } from './usage.js';
import {
  cursorValue,
  encodeListCursor,
  encodeParentListCursor,
  type ListQueryInput,
  parseListQuery,
  storedListSql,
} from './list-query.js';
import { embedConfigFrom, embedText, toFloat32 } from '../search/embed.js';
import { fail, isFileSdkError } from '../errors/error.js';
import {
  filterReadableFileIds,
  findLiveDuplicateRows,
  listGroupFileRows,
  parseDuplicateReportQuery,
  queryDuplicateGroups,
} from './dedup-find.js';
import { fingerprintFor, parseSearchInput } from '../search/query.js';
import { queueScope } from '../queue/processing-queue.js';
import { rankEmbeddings } from '../search/rank.js';
import {
  readUsageCache,
  usageCacheKey,
  writeUsageCache,
} from '../security/usage-cache.js';
import { requireFolderInTenant } from './folders.js';
import { toAssetInfo } from './asset-info.js';
import { type FileRow, SUMMARY_BATCH_CAP } from './service-model.js';

export async function get(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
  opts?: GetFileOptions & { detailed?: boolean },
): Promise<FileRecord> {
  // Public entry point only: service methods and background work call the
  // private `readFile`, so a `get` never nests a `file.read` span inside
  // another operation or a worker job.
  return rt.traced(
    ctx,
    'file.read',
    () => ({ 'filevora.file.id': fileId }),
    () => rt.readFile(fileId, ctx, opts),
  );
}

export async function readFile(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
  opts?: GetFileOptions & { detailed?: boolean },
): Promise<FileRecord> {
  const visibility = opts?.includeTrashed
    ? NOT_TOMBSTONE_PREDICATE
    : LIVE_FILE_PREDICATE;
  const sql = await rt.db();
  const row = await sql.get<FileRow>(
    `SELECT ${await assetStarSelect(sql)} FROM files WHERE id = ? AND tenant_id = ? AND ${visibility}`,
    [fileId, ctx.principal.tenantId],
  );
  if (!row || row.upload_state === 'aborted') throw fail('FILE_NOT_FOUND');
  const record = await mapFile(await rt.db(), row);
  record.variants = await loadVariants(await rt.db(), row.id);
  await attachTags(await rt.db(), record);
  const favorite = await (
    await rt.db()
  )
    .get<{ asset_id: string }>(
      'SELECT asset_id FROM filevora_asset_favorites WHERE tenant_id = ? AND principal_id = ? AND asset_id = ?',
      [ctx.principal.tenantId, ctx.principal.id, record.id],
    )
    .catch(() => undefined);
  record.favorited = Boolean(favorite);
  record.info = toAssetInfo(record, { detailed: opts?.detailed ?? true });
  await rt.attachPlaceholders(await rt.db(), [record], [row.content_id]);
  return record;
}

export async function attachPlaceholders(
  rt: ServiceHandle,
  sql: Sql,
  records: FileRecord[],
  contentIds: Array<string | null | undefined>,
): Promise<void> {
  if (!rt.config.placeholders.enabled || records.length === 0) return;
  const map = await loadPlaceholdersByContentIds(
    sql,
    contentIds.filter((id): id is string => Boolean(id)),
  );
  applyPlaceholdersToRecords(records, contentIds, map);
}

/**
 * Read many assets in request order. Missing or deleted ids are skipped.
 * More than 20 ids return summary `asset` blocks instead of detailed ones.
 */
export async function getMany(
  rt: ServiceHandle,
  assetIds: string[],
  ctx: RequestContext,
  opts?: GetFileOptions,
): Promise<FileRecord[]> {
  return rt.traced(ctx, 'file.read', {}, () =>
    rt.readMany(assetIds, ctx, opts),
  );
}

export async function readMany(
  rt: ServiceHandle,
  assetIds: string[],
  ctx: RequestContext,
  opts?: GetFileOptions,
): Promise<FileRecord[]> {
  const ids = Array.isArray(assetIds) ? assetIds : [];
  const detailed = ids.length <= SUMMARY_BATCH_CAP;
  const assets: FileRecord[] = [];
  const contentIds: Array<string | null | undefined> = [];
  const sql = await rt.db();
  const visibility = opts?.includeTrashed
    ? NOT_TOMBSTONE_PREDICATE
    : LIVE_FILE_PREDICATE;
  for (const id of ids) {
    if (typeof id !== 'string') continue;
    try {
      const row = await sql.get<FileRow>(
        `SELECT ${await assetStarSelect(sql)} FROM files WHERE id = ? AND tenant_id = ? AND ${visibility}`,
        [id, ctx.principal.tenantId],
      );
      if (!row || row.upload_state === 'aborted') continue;
      const record = await mapFile(sql, row);
      record.variants = await loadVariants(sql, row.id);
      await attachTags(sql, record);
      const favorite = await sql
        .get<{ asset_id: string }>(
          'SELECT asset_id FROM filevora_asset_favorites WHERE tenant_id = ? AND principal_id = ? AND asset_id = ?',
          [ctx.principal.tenantId, ctx.principal.id, record.id],
        )
        .catch(() => undefined);
      record.favorited = Boolean(favorite);
      record.info = toAssetInfo(record, { detailed });
      assets.push(record);
      contentIds.push(row.content_id);
    } catch (error) {
      if (!isFileSdkError(error) || error.code !== 'FILE_NOT_FOUND')
        throw error;
    }
  }
  await rt.attachPlaceholders(sql, assets, contentIds);
  return assets;
}

export async function listFileIds(
  rt: ServiceHandle,
  query: { limit?: number; cursor?: string },
  ctx: RequestContext,
): Promise<{ fileIds: string[]; nextCursor: string | null }> {
  const page = await rt.listPage(query, ctx);
  return {
    fileIds: page.items.map((item) => item.id),
    nextCursor: page.nextCursor,
  };
}

export async function list(
  rt: ServiceHandle,
  query: ListQueryInput,
  ctx: RequestContext,
): Promise<Page<FileRecord>> {
  return rt.traced(ctx, 'file.list', {}, () => rt.listPage(query, ctx));
}

/** Live tenant duplicates of one file (ADR 0039). Works when dedup.mode is off. */
export async function findDuplicates(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
): Promise<FileRecord[]> {
  return rt.traced(
    ctx,
    'file.read',
    () => ({ 'filevora.file.id': fileId }),
    () => rt.findDuplicatesPage(fileId, ctx),
  );
}

export async function findDuplicatesPage(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
): Promise<FileRecord[]> {
  const record = await rt.readFile(fileId, ctx);
  if (
    ctx.authorize &&
    !(await canReadFile(ctx, fileId, record.ownerId, ctx.authorize))
  ) {
    throw fail('FORBIDDEN');
  }
  const checksum = record.checksum;
  if (!checksum) return [];
  const detectedMime = record.detectedMime ?? '';
  const sql = await rt.db();
  const rows = await findLiveDuplicateRows(sql, {
    tenantId: ctx.principal.tenantId,
    excludeFileId: fileId,
    checksum,
    bytes: record.bytes,
    detectedMime,
  });
  const readable = await filterReadableFileIds(ctx, rows);
  const files: FileRecord[] = [];
  for (const id of readable) {
    files.push(await rt.readFile(id, ctx));
  }
  return files;
}

/** Tenant duplicate groups (requires dedup.report). */
export async function duplicateReport(
  rt: ServiceHandle,
  ctx: RequestContext,
  options: DuplicateReportOptions = {},
): Promise<Page<DuplicateReportGroup>> {
  return rt.traced(ctx, 'dedup.report', {}, () =>
    rt.duplicateReportPage(ctx, options),
  );
}

export async function duplicateReportPage(
  rt: ServiceHandle,
  ctx: RequestContext,
  options: DuplicateReportOptions,
): Promise<Page<DuplicateReportGroup>> {
  const parsed = parseDuplicateReportQuery(options);
  const sql = await rt.db();
  const { groups, nextCursor } = await queryDuplicateGroups(
    sql,
    ctx.principal.tenantId,
    parsed,
  );
  for (const group of groups) {
    const rows = await listGroupFileRows(
      sql,
      ctx.principal.tenantId,
      group,
      parsed.ownerId,
    );
    group.fileIds = await filterReadableFileIds(ctx, rows);
  }
  return { items: groups, nextCursor };
}

export async function listPage(
  rt: ServiceHandle,
  query: ListQueryInput,
  ctx: RequestContext,
): Promise<Page<FileRecord>> {
  const parsed = parseListQuery(query, rt.config);
  if (parsed.parent && parsed.parent !== 'root') {
    await requireFolderInTenant(
      await rt.db(),
      ctx.principal.tenantId,
      parsed.parent,
    );
  }
  const rows = await rt.listStored(parsed, ctx);
  const sql = await rt.db();
  const page: FileRecord[] = [];
  const slice = rows.slice(0, parsed.limit);
  const contentIds: Array<string | null | undefined> = [];
  for (const row of slice) {
    const record = await mapFile(sql, row);
    record.variants = await loadVariants(sql, row.id);
    await attachTags(sql, record);
    record.info = toAssetInfo(record, { detailed: true });
    page.push(record);
    contentIds.push(row.content_id);
  }
  await rt.attachPlaceholders(sql, page, contentIds);
  const last = rows[parsed.limit - 1];
  const next =
    rows.length > parsed.limit && last
      ? parsed.parent
        ? encodeParentListCursor(
            parsed.parent,
            cursorValue(last, parsed.sort),
            last.id,
          )
        : encodeListCursor(cursorValue(last, parsed.sort), last.id)
      : null;
  return { items: page, nextCursor: next };
}

/**
 * Semantic search over described assets. Stored mode and a Gemini key are required.
 *
 * @experimental Shipped and tested, but excluded from the 1.0 semver stability promise.
 */
export async function semanticSearch(
  rt: ServiceHandle,
  input: SemanticSearchFilesInput,
  ctx: RequestContext,
): Promise<SemanticSearchFilesPage> {
  // Never the query text; only the result count.
  return rt.traced(ctx, 'file.list', {}, async () => {
    const page = await rt.searchSemantic(input, ctx);
    rt.tel.setAttributes({ 'filevora.count': page.items.length });
    return page;
  });
}

export async function searchSemantic(
  rt: ServiceHandle,
  input: SemanticSearchFilesInput,
  ctx: RequestContext,
): Promise<SemanticSearchFilesPage> {
  const { descriptions, search } = rt.config;
  if (!descriptions.apiKey) {
    throw fail('DESCRIPTION_NOT_CONFIGURED', {
      message: DESCRIPTION_KEY_MESSAGE,
    });
  }
  const parsed = parseSearchInput(input, {
    minScore: search.minScore,
    maxResults: search.maxResults,
    config: rt.config,
  });
  // Trashed rows never appear in semantic search (embeddings stay for restore).
  parsed.filters.trashed = 'exclude';
  const fingerprint = fingerprintFor(
    parsed,
    search.embeddingModel,
    search.embeddingDimensions,
  );
  const cursor = parsed.cursor
    ? decodeSearchCursor(parsed.cursor, fingerprint)
    : undefined;
  const returned = cursor?.n ?? 0;
  const remaining = parsed.maxResults - returned;
  if (remaining <= 0) {
    throw fail('SEMANTIC_SEARCH_QUERY_INVALID', {
      message: CURSOR_MISMATCH_MESSAGE,
    });
  }
  const pageSize = Math.min(parsed.limit, remaining);
  const cacheKey = QueryVectorCache.key(
    search.embeddingModel,
    search.embeddingDimensions,
    parsed.query,
  );
  let queryBytes = rt.queryVectors.get(cacheKey);
  if (!queryBytes) {
    queryBytes = await embedText(embedConfigFrom(rt.config), {
      text: parsed.query,
      task: 'RETRIEVAL_QUERY',
    });
    rt.queryVectors.set(cacheKey, queryBytes);
  }
  const sql = await rt.db();
  const ranked = await rankEmbeddings({
    sql,
    tenantId: ctx.principal.tenantId,
    model: search.embeddingModel,
    dimensions: search.embeddingDimensions,
    queryVector: toFloat32(queryBytes),
    filters: parsed.filters,
    minScoreMicros: parsed.minScoreMicros,
    ...(cursor ? { after: { scoreMicros: cursor.s, assetId: cursor.id } } : {}),
    pageSize,
  });
  const rows = ranked.hits.length
    ? await sql.all<FileRow>(
        `SELECT ${await assetStarSelect(sql)} FROM files WHERE tenant_id = ? AND ${LIVE_FILE_PREDICATE} AND id IN (${ranked.hits.map(() => '?').join(', ')})`,
        [ctx.principal.tenantId, ...ranked.hits.map((hit) => hit.assetId)],
      )
    : [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const items: SemanticSearchFilesPage['items'] = [];
  const searchFiles: FileRecord[] = [];
  const contentIds: Array<string | null | undefined> = [];
  for (const hit of ranked.hits) {
    const row = byId.get(hit.assetId);
    if (!row) continue;
    const file = await mapFile(sql, row);
    file.variants = await loadVariants(sql, row.id);
    await attachTags(sql, file);
    file.info = toAssetInfo(file, { detailed: true });
    searchFiles.push(file);
    contentIds.push(row.content_id);
    items.push({ score: microsToScore(hit.scoreMicros), file });
  }
  await rt.attachPlaceholders(sql, searchFiles, contentIds);
  const last = ranked.hits[ranked.hits.length - 1];
  const capped = ranked.hasMore && pageSize === remaining;
  return {
    items,
    nextCursor:
      ranked.hasMore && !capped && last
        ? encodeSearchCursor({
            v: 1,
            s: last.scoreMicros,
            id: last.assetId,
            n: returned + ranked.hits.length,
            qh: fingerprint,
          })
        : null,
    meta: {
      model: search.embeddingModel,
      dimensions: search.embeddingDimensions,
      minScore: parsed.minScore,
      maxResults: parsed.maxResults,
      candidatesScored: ranked.candidatesScored,
      capped,
    },
  };
}

export async function listStored(
  rt: ServiceHandle,
  query: ReturnType<typeof parseListQuery>,
  ctx: RequestContext,
): Promise<FileRow[]> {
  const sql = await rt.db();
  const compiled = storedListSql(
    query,
    ctx.principal.tenantId,
    ctx.principal.id,
    await assetStarSelect(sql),
  );
  return sql.all<FileRow>(compiled.sql, compiled.params);
}

/**
 * Tenant (or owner) usage report. Reads an optional Redis cache under
 * `filevora:usage:v2:` when `usage.cacheTtlSeconds` > 0. Pass `fresh: true`
 * to bypass. Quota enforcement never uses this cache.
 */
export async function getUsage(
  rt: ServiceHandle,
  ctx: RequestContext,
  options: GetUsageOptions = {},
): Promise<UsageReport> {
  return rt.traced(ctx, 'usage.read', {}, () => rt.readUsage(ctx, options));
}

export async function readUsage(
  rt: ServiceHandle,
  ctx: RequestContext,
  options: GetUsageOptions,
  recordCacheHit = true,
): Promise<UsageReport> {
  const tenantId = ctx.principal.tenantId;
  const ownerId = options.ownerId?.trim() || undefined;
  const ttl = rt.config.usage.cacheTtlSeconds;
  const scope = queueScope(rt.config);
  const cacheKey = usageCacheKey(tenantId, ownerId, scope);
  if (!options.fresh && ttl > 0) {
    const cached = await readUsageCache<UsageReport>(cacheKey);
    const hit = Boolean(cached && cached.schemaVersion === 1);
    // Set only when the cache was consulted.
    if (recordCacheHit) {
      rt.tel.setAttributes({ 'filevora.usage.cache_hit': hit });
    }
    if (cached && hit) {
      return { ...cached, cached: true };
    }
  }
  const sql = await rt.db();
  const report = await rt.tel.span('filevora.usage.compute', {}, () =>
    computeUsageReport(sql, {
      tenantId,
      ...(ownerId ? { ownerId } : {}),
      resolved: rt.resolvedQuota(ctx),
    }),
  );
  if (ttl > 0) await writeUsageCache(cacheKey, report, ttl);
  return report;
}

/**
 * Operator listing: page through tenants that have files and report usage
 * for each. Does not load every tenant into memory at once.
 */
export async function getUsageAll(
  rt: ServiceHandle,
  ctx: RequestContext,
  opts: { limit?: number; cursor?: string; fresh?: boolean } = {},
): Promise<{
  items: UsageReport[];
  nextCursor: string | null;
}> {
  return rt.traced(ctx, 'usage.read', {}, async () => {
    const result = await rt.readUsageAll(ctx, opts);
    rt.tel.setAttributes({ 'filevora.count': result.items.length });
    return result;
  });
}

export async function readUsageAll(
  rt: ServiceHandle,
  ctx: RequestContext,
  opts: { limit?: number; cursor?: string; fresh?: boolean },
): Promise<{
  items: UsageReport[];
  nextCursor: string | null;
}> {
  const sql = await rt.db();
  const page = await listUsageTenantIds(sql, {
    limit: opts.limit ?? 50,
    ...(opts.cursor ? { after: opts.cursor } : {}),
  });
  const items: UsageReport[] = [];
  for (const tenantId of page.tenantIds) {
    items.push(
      await rt.readUsage(
        {
          principal: { id: ctx.principal.id, tenantId },
          ...(ctx.policy ? { policy: ctx.policy } : {}),
        },
        { fresh: opts.fresh === true },
        false,
      ),
    );
  }
  return { items, nextCursor: page.nextCursor };
}
