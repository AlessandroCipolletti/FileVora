import type { ResolvedConfig } from '../config/load.js';
import { fail } from '../errors/error.js';
import { readHlsMetadata } from '../hls/metadata.js';
import type { Sql } from '../metadata/sqlite.js';
import { versionMetadataSelect } from '../metadata/version-columns.js';
import { signDeliveryToken, versionTokenName } from '../security/delivery.js';
import { hlsMasterUrl } from '../security/hls-token.js';
import type {
  FolderContents,
  FolderContentsFileItem,
  FolderContentsFolderItem,
  FolderContentsItem,
  FolderContentsVersion,
  FolderPathSegment,
  TrashedListFilter,
} from '../types/index.js';
import {
  LIVE_FILE_PREDICATE,
  NOT_TOMBSTONE_PREDICATE,
  TRASHED_FILE_PREDICATE,
} from './live-file.js';
import type { RequestContext } from './request-context.js';

/** A contents path longer than this is `FOLDER_TOO_DEEP`. Depth 32 is allowed. */
const MAX_FOLDER_DEPTH = 32;

const TRASHED_FILTERS = ['exclude', 'include', 'only'] as const;

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

type OpenSql = () => Promise<Sql>;

export interface ListFolderContentsInput {
  parent?: string | null;
  page?: number;
  limit?: number;
  trashed?: TrashedListFilter | string;
}

interface ParsedContentsQuery {
  parentToken: string | null;
  page: number;
  limit: number;
  offset: number;
  trashed: TrashedListFilter;
}

interface ContentsRow {
  sort_key: number | string;
  sort_name: string;
  id: string;
  parent_id: string | null;
  created_at: string;
  bytes: number | string | null;
  detected_mime: string | null;
  declared_mime: string | null;
  last_accessed_at: string | null;
  description_short: string | null;
  url_salt: string | null;
  visibility: string | null;
}

interface VersionRow {
  file_id: string;
  name: string;
  mime: string;
  bytes: number | string;
  metadata_json: string | null;
}

interface SignFile {
  salt: string;
  visibility: 'public' | 'private';
}

interface PathRow {
  id: string;
  name: string;
  parent_id: string | null;
}

/**
 * Paged child folders then files. Counts and the page are SQL (`LIMIT`/`OFFSET`
 * over `UNION ALL`), keyed by `(tenant_id, parent_id)`. Ready derived versions
 * are signed here. This does not authorize `delivery.sign`, mint delivery URLs,
 * or write `last_accessed_at` / `updated_at`.
 */
export async function listFolderContents(
  config: ResolvedConfig,
  open: OpenSql,
  signingSecret: () => string,
  input: ListFolderContentsInput,
  ctx: RequestContext,
): Promise<FolderContents> {
  if (!config.defaults.folders) throw fail('FOLDERS_DISABLED');
  await authorizeContents(ctx);
  const query = parseContentsQuery(input);
  const sql = await open();
  const tenantId = ctx.principal.tenantId;
  const parentId = await resolveContentsParent(
    sql,
    tenantId,
    query.parentToken,
    query.trashed,
  );
  const folderWhere = scopedWhere(
    tenantId,
    parentId,
    folderTrashSql(query.trashed),
  );
  const fileWhere = scopedWhere(
    tenantId,
    parentId,
    fileTrashSql(query.trashed),
  );
  const [folderCount, fileCount] = await Promise.all([
    countRows(sql, 'filevora_folders', folderWhere),
    countRows(sql, 'filevora_assets', fileWhere),
  ]);
  const rows = await sql.all<ContentsRow>(
    contentsPageSql(folderWhere.sql, fileWhere.sql),
    [...fileWhere.params, ...folderWhere.params, query.limit, query.offset],
  );
  const path =
    parentId === null ? [] : await contentsPath(sql, tenantId, parentId);
  const items = await projectItems(sql, config, signingSecret, rows);
  return {
    parentId,
    path,
    items,
    page: query.page,
    limit: query.limit,
    total: folderCount + fileCount,
  };
}

async function authorizeContents(ctx: RequestContext): Promise<void> {
  if (!ctx.authorize) return;
  const allowed = await ctx.authorize({
    principal: ctx.principal,
    operation: 'folder.contents',
    file: null,
  });
  if (!allowed) throw fail('FORBIDDEN');
}

function parseContentsQuery(
  input: ListFolderContentsInput,
): ParsedContentsQuery {
  const page = parsePage(input.page);
  const limit = parseLimit(input.limit);
  const offset = (page - 1) * limit;
  if (!Number.isSafeInteger(offset)) {
    throw fail('LIST_QUERY_INVALID', {
      message: 'page must be an integer of at least 1.',
    });
  }
  return {
    parentToken: parseParentToken(input.parent),
    page,
    limit,
    offset,
    trashed: parseTrashed(input.trashed),
  };
}

/**
 * Omitted, null, and `root` are the root (`null` means look up no folder).
 * Any other string is a folder id to load.
 */
function parseParentToken(parent: string | null | undefined): string | null {
  if (parent === undefined || parent === null || parent === 'root') return null;
  if (
    typeof parent !== 'string' ||
    parent.length === 0 ||
    parent !== parent.trim()
  ) {
    throw fail('LIST_QUERY_INVALID', {
      message: 'parent must be root or a folder id.',
    });
  }
  return parent;
}

function parsePage(value: number | undefined): number {
  if (value === undefined) return DEFAULT_PAGE;
  if (!Number.isInteger(value) || value < 1) {
    throw fail('LIST_QUERY_INVALID', {
      message: 'page must be an integer of at least 1.',
    });
  }
  return value;
}

function parseLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw fail('LIST_QUERY_INVALID', {
      message: 'limit must be an integer from 1 to 100.',
    });
  }
  return value;
}

function parseTrashed(
  value: TrashedListFilter | string | undefined,
): TrashedListFilter {
  if (value === undefined || value === '') return 'exclude';
  const trashed = String(value).toLowerCase();
  if (!TRASHED_FILTERS.includes(trashed as TrashedListFilter)) {
    throw fail('LIST_QUERY_INVALID', {
      message: `trashed must be one of ${TRASHED_FILTERS.join(', ')}.`,
    });
  }
  return trashed as TrashedListFilter;
}

async function resolveContentsParent(
  sql: Sql,
  tenantId: string,
  parentToken: string | null,
  trashed: TrashedListFilter,
): Promise<string | null> {
  if (parentToken === null) return null;
  const folder = await sql.get<{ id: string; trashed_at: string | null }>(
    `SELECT id, trashed_at FROM filevora_folders WHERE id = ? AND tenant_id = ?`,
    [parentToken, tenantId],
  );
  if (!folder) throw fail('FOLDER_NOT_FOUND');
  if (folder.trashed_at && trashed !== 'only') throw fail('FOLDER_NOT_FOUND');
  return folder.id;
}

function folderTrashSql(trashed: TrashedListFilter): string {
  if (trashed === 'only') return 'trashed_at IS NOT NULL';
  if (trashed === 'include') return '';
  return 'trashed_at IS NULL';
}

function fileTrashSql(trashed: TrashedListFilter): string {
  const visibility =
    trashed === 'only'
      ? TRASHED_FILE_PREDICATE
      : trashed === 'include'
        ? NOT_TOMBSTONE_PREDICATE
        : LIVE_FILE_PREDICATE;
  return `${visibility} AND upload_state <> 'aborted'`;
}

function scopedWhere(
  tenantId: string,
  parentId: string | null,
  extra: string,
): { sql: string; params: unknown[] } {
  const parts = ['tenant_id = ?'];
  const params: unknown[] = [tenantId];
  if (parentId === null) parts.push('parent_id IS NULL');
  else {
    parts.push('parent_id = ?');
    params.push(parentId);
  }
  if (extra.length > 0) parts.push(extra);
  return { sql: parts.join(' AND '), params };
}

async function countRows(
  sql: Sql,
  table: 'filevora_folders' | 'filevora_assets',
  where: { sql: string; params: unknown[] },
): Promise<number> {
  const row = await sql.get<{ n: number | string | null }>(
    `SELECT COUNT(*) AS n FROM ${table} WHERE ${where.sql}`,
    where.params,
  );
  return Number(row?.n ?? 0);
}

/**
 * The file arm is first so UNION column types follow `filevora_assets`.
 * `sort_key` 0 still sorts folders ahead of files.
 */
function contentsPageSql(folderWhere: string, fileWhere: string): string {
  return `
    SELECT
      1 AS sort_key,
      display_name AS sort_name,
      id,
      parent_id,
      created_at,
      bytes,
      detected_mime,
      declared_mime,
      last_accessed_at,
      description_short,
      url_salt,
      visibility
    FROM filevora_assets
    WHERE ${fileWhere}
    UNION ALL
    SELECT
      0 AS sort_key,
      name AS sort_name,
      id,
      parent_id,
      created_at,
      NULL AS bytes,
      NULL AS detected_mime,
      NULL AS declared_mime,
      NULL AS last_accessed_at,
      NULL AS description_short,
      NULL AS url_salt,
      NULL AS visibility
    FROM filevora_folders
    WHERE ${folderWhere}
    ORDER BY 1 ASC, 2 ASC, 3 ASC
    LIMIT ? OFFSET ?`;
}

/**
 * Walk `parent_id` to the root, at most 32 steps, then reverse.
 * A missing ancestor stops the walk. The requested folder is included.
 */
async function contentsPath(
  sql: Sql,
  tenantId: string,
  folderId: string,
): Promise<FolderPathSegment[]> {
  const chain: FolderPathSegment[] = [];
  const seen = new Set<string>();
  let current: string | null = folderId;
  let first = true;
  while (current !== null) {
    if (seen.has(current)) break;
    if (chain.length >= MAX_FOLDER_DEPTH) throw fail('FOLDER_TOO_DEEP');
    seen.add(current);
    const row: PathRow | undefined = await sql.get<PathRow>(
      `SELECT id, name, parent_id FROM filevora_folders
       WHERE id = ? AND tenant_id = ?`,
      [current, tenantId],
    );
    if (!row) {
      if (first) throw fail('FOLDER_NOT_FOUND');
      break;
    }
    first = false;
    chain.push({ id: row.id, name: row.name });
    current = row.parent_id;
  }
  chain.reverse();
  return chain;
}

async function projectItems(
  sql: Sql,
  config: ResolvedConfig,
  signingSecret: () => string,
  rows: ContentsRow[],
): Promise<FolderContentsItem[]> {
  const signFiles = new Map<string, SignFile>();
  const fileIds: string[] = [];
  for (const row of rows) {
    if (isFolderRow(row)) continue;
    fileIds.push(row.id);
    signFiles.set(row.id, {
      salt: row.url_salt ?? '',
      visibility: row.visibility === 'public' ? 'public' : 'private',
    });
  }
  const versions = await versionsForPage(
    sql,
    config,
    signingSecret,
    fileIds,
    signFiles,
  );
  return rows.map((row) =>
    isFolderRow(row)
      ? toFolderItem(row)
      : toFileItem(row, versions.get(row.id) ?? []),
  );
}

function isFolderRow(row: ContentsRow): boolean {
  return Number(row.sort_key) === 0;
}

function toFolderItem(row: ContentsRow): FolderContentsFolderItem {
  return {
    kind: 'folder',
    id: row.id,
    name: row.sort_name,
    parentId: row.parent_id ?? null,
    createdAt: row.created_at,
  };
}

function toFileItem(
  row: ContentsRow,
  versions: FolderContentsVersion[],
): FolderContentsFileItem {
  const detected = row.detected_mime;
  const declared = row.declared_mime;
  return {
    kind: 'file',
    id: row.id,
    name: row.sort_name,
    bytes: Number(row.bytes ?? 0),
    contentType:
      typeof detected === 'string' && detected.length > 0
        ? detected
        : typeof declared === 'string' && declared.length > 0
          ? declared
          : 'application/octet-stream',
    createdAt: row.created_at,
    lastAccessedAt: row.last_accessed_at ?? null,
    description:
      typeof row.description_short === 'string' ? row.description_short : null,
    versions,
  };
}

async function versionsForPage(
  sql: Sql,
  config: ResolvedConfig,
  signingSecret: () => string,
  fileIds: string[],
  signFiles: Map<string, SignFile>,
): Promise<Map<string, FolderContentsVersion[]>> {
  const grouped = new Map<string, FolderContentsVersion[]>();
  if (fileIds.length === 0) return grouped;
  const metadata = await versionMetadataSelect(sql);
  const rows = await sql.all<VersionRow>(
    `SELECT file_id, name, mime, bytes, ${metadata}
     FROM filevora_asset_versions
     WHERE status = 'ready' -- failed versions, including failed smart rows, stay out of listings
       AND name <> 'original'
       AND name <> '_original'
       AND file_id IN (${fileIds.map(() => '?').join(', ')})
     ORDER BY name ASC, id ASC`,
    fileIds,
  );
  if (rows.length === 0) return grouped;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const exp = nowSeconds + config.delivery.urlTtlSeconds;
  const hlsExp = nowSeconds + config.hls.urlTtlSeconds;
  const secret = signingSecret();
  const baseUrl = (config.publicBaseUrl ?? 'http://localhost').replace(
    /\/$/,
    '',
  );
  const expiresAt = new Date(exp * 1000).toISOString();
  const hlsExpiresAt = new Date(hlsExp * 1000).toISOString();
  for (const row of rows) {
    const file = signFiles.get(row.file_id);
    if (!file) continue;
    const item = toVersion(row, file, {
      baseUrl,
      secret,
      exp,
      hlsExp,
      expiresAt,
      hlsExpiresAt,
    });
    if (!item) continue;
    const list = grouped.get(row.file_id);
    if (list) list.push(item);
    else grouped.set(row.file_id, [item]);
  }
  return grouped;
}

function toVersion(
  row: VersionRow,
  file: SignFile,
  sign: {
    baseUrl: string;
    secret: string;
    exp: number;
    hlsExp: number;
    expiresAt: string;
    hlsExpiresAt: string;
  },
): FolderContentsVersion | null {
  const bytes = Number(row.bytes);
  if (row.name === 'hls') {
    const meta = readHlsMetadata(row.metadata_json);
    if (!meta) return null;
    return {
      name: 'hls',
      mimeType: row.mime,
      bytes,
      url: hlsMasterUrl({
        baseUrl: sign.baseUrl,
        secret: sign.secret,
        fileId: row.file_id,
        packageId: meta.packageId,
        salt: file.salt,
        visibility: file.visibility,
        exp: sign.hlsExp,
      }),
      expiresAt: sign.hlsExpiresAt,
    };
  }
  const token = signDeliveryToken(sign.secret, {
    fileId: row.file_id,
    version: versionTokenName(row.name),
    exp: sign.exp,
    salt: file.salt,
  });
  return {
    name: row.name,
    mimeType: row.mime,
    bytes,
    url: `${sign.baseUrl}/content/${token}`,
    expiresAt: sign.expiresAt,
  };
}
