import { createHash } from 'node:crypto';
import type { ResolvedConfig } from '../config/load.js';
import { fail } from '../errors/error.js';
import { createId, nowIso } from '../ids.js';
import { trackMysqlQuotaLock } from '../metadata/quota-lock.js';
import type { Sql } from '../metadata/sqlite.js';
import type {
  DeleteFolderResult,
  FileOperation,
  FolderRecord,
  Page,
  TrashedListFilter,
} from '../types/index.js';
import {
  publishCommittedWake,
  recordSystemEventRow,
} from '../webhooks/notify.js';
import { assertFolderName } from './folder-name.js';
import { decodeListCursor, encodeParentListCursor } from './list-cursor.js';
import type { RequestContext } from './request-context.js';

/** Depth is 1-based from the root. The 32nd nested folder is allowed. */
const MAX_FOLDER_DEPTH = 32;

const FOLDER_ID = /^fld_[A-Za-z0-9_-]+$/;

const FOLDER_COLUMNS =
  'id, tenant_id, parent_id, name, created_at, updated_at, trashed_at';

const TRASHED_FILTERS = ['exclude', 'include', 'only'] as const;

type FolderMutation = Extract<
  FileOperation,
  | 'folder.create'
  | 'folder.list'
  | 'folder.rename'
  | 'folder.move'
  | 'folder.delete'
  | 'folder.trash'
  | 'folder.restore'
>;

interface FolderRow {
  id: string;
  tenant_id: string;
  parent_id: string | null;
  name: string;
  created_at: string;
  updated_at: string;
  trashed_at: string | null;
}

type OpenSql = () => Promise<Sql>;

export interface ListFoldersInput {
  parent: string;
  limit?: number;
  cursor?: string;
  trashed?: TrashedListFilter | string;
}

interface ParsedFolderList {
  token: string;
  parentId: string | null;
  limit: number;
  cursor: { value: string; id: string } | null;
  trashed: TrashedListFilter;
}

function requireFolders(config: ResolvedConfig): void {
  if (!config.defaults.folders) throw fail('FOLDERS_DISABLED');
}

/**
 * Parent for a file insert or move.
 * Omitted or null is the root and does not require the feature.
 * A string requires folders and a folder row in this tenant.
 * A file id is not a parent. Folder depth does not apply to files.
 */
export async function resolveFileParent(
  config: ResolvedConfig,
  sql: Sql,
  tenantId: string,
  parentId: string | null | undefined,
): Promise<string | null> {
  if (parentId === undefined || parentId === null) return null;
  if (!config.defaults.folders) throw fail('FOLDERS_DISABLED');
  if (typeof parentId !== 'string' || parentId.length === 0) {
    throw fail('FOLDER_NOT_FOUND');
  }
  const folder = await loadFolder(sql, tenantId, parentId);
  if (!folder) throw fail('FOLDER_NOT_FOUND');
  return folder.id;
}

function tenantIdOf(ctx: RequestContext): string {
  return ctx.principal.tenantId;
}

async function authorizeFolder(
  ctx: RequestContext,
  operation: FolderMutation,
): Promise<void> {
  if (!ctx.authorize) return;
  const allowed = await ctx.authorize({
    principal: ctx.principal,
    operation,
    file: null,
  });
  if (!allowed) throw fail('FORBIDDEN');
}

/**
 * Serialize sibling-name checks for one parent. Distinct from `lockQuota`
 * (`fvq:`): folder creates must not take the tenant quota lock.
 * Postgres: `pg_advisory_xact_lock`, released on COMMIT/ROLLBACK.
 * MySQL: `GET_LOCK`, tracked and released the same way quota locks are.
 * SQLite: no extra statement; the caller's `BEGIN IMMEDIATE` serializes.
 * Call inside the transaction that inserts, renames, or moves.
 */
async function lockNamed(sql: Sql, key: string): Promise<void> {
  if (sql.dialect === 'postgres') {
    await sql.get(`SELECT pg_advisory_xact_lock(hashtext(?)::bigint)`, [key]);
    return;
  }
  if (sql.dialect === 'mysql') {
    const row = await sql.get<{ folder_lock: number | null }>(
      `SELECT GET_LOCK(?, 30) AS folder_lock`,
      [key],
    );
    if (Number(row?.folder_lock) !== 1) {
      throw fail('STORAGE_UNAVAILABLE', {
        message: 'Timed out waiting for the folder parent lock.',
      });
    }
    trackMysqlQuotaLock(key);
  }
}

async function lockFolderParent(
  sql: Sql,
  tenantId: string,
  parentId: string | null,
): Promise<void> {
  await lockNamed(sql, folderLockKey(tenantId, parentId));
}

/**
 * One lock for the whole tenant tree. Move and delete take it before they
 * change `parent_id`, so two moves cannot form a cycle and a create cannot
 * land in a folder that delete has already removed.
 * SQLite `BEGIN IMMEDIATE` already serializes writes. Postgres and MySQL do not.
 */
async function lockFolderTree(sql: Sql, tenantId: string): Promise<void> {
  const digest = createHash('sha256')
    .update(`${tenantId}\0tree`)
    .digest('hex')
    .slice(0, 32);
  await lockNamed(sql, `fvf:tree:${digest}`);
}

function folderLockKey(tenantId: string, parentId: string | null): string {
  const parent = parentId ?? 'root';
  const digest = createHash('sha256')
    .update(`${tenantId}\0${parent}`)
    .digest('hex')
    .slice(0, 32);
  return `fvf:${digest}`;
}

function optionalParent(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length === 0) {
    throw fail('FOLDER_NOT_FOUND');
  }
  return value;
}

function requiredParent(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length === 0) {
    throw fail('FOLDER_NOT_FOUND');
  }
  return value;
}

async function loadFolder(
  sql: Sql,
  tenantId: string,
  id: string,
): Promise<FolderRow | undefined> {
  return sql.get<FolderRow>(
    `SELECT ${FOLDER_COLUMNS} FROM filevora_folders WHERE id = ? AND tenant_id = ?`,
    [id, tenantId],
  );
}

/** Missing and other-tenant folder ids are FOLDER_NOT_FOUND. A trashed row still exists. */
export async function requireFolderInTenant(
  sql: Sql,
  tenantId: string,
  folderId: string,
): Promise<void> {
  const folder = await loadFolder(sql, tenantId, folderId);
  if (!folder) throw fail('FOLDER_NOT_FOUND');
}

function toFolderRecord(row: FolderRow): FolderRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    parentId: row.parent_id ?? null,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    trashedAt: row.trashed_at ?? null,
  };
}

/**
 * Null `parent_id` is not equal to NULL. A bound NULL in `(? IS NULL …)`
 * has no type on Postgres (`42P18`), so the root and a folder parent are
 * two statements. Two root folders still cannot share a name.
 */
async function assertSiblingNameFree(
  sql: Sql,
  tenantId: string,
  parentId: string | null,
  name: string,
  excludeId: string,
): Promise<void> {
  const parentClause =
    parentId === null ? 'parent_id IS NULL' : 'parent_id = ?';
  const params =
    parentId === null
      ? [tenantId, name, excludeId]
      : [tenantId, name, parentId, excludeId];
  const row = await sql.get<{ id: string }>(
    `SELECT id FROM filevora_folders
     WHERE tenant_id = ? AND name = ?
       AND ${parentClause}
       AND id <> ?`,
    params,
  );
  if (row) throw fail('FOLDER_NAME_TAKEN');
}

/**
 * Depth of `startId` (1-based). Walks at most 33 nodes. Seeing `movingId`
 * is a cycle. A chain that cannot finish within 32 steps is too deep.
 */
async function ancestorDepth(
  sql: Sql,
  tenantId: string,
  startId: string,
  movingId: string | null,
): Promise<number> {
  let current: string | null = startId;
  let depth = 0;
  const seen = new Set<string>();
  while (current !== null) {
    if (movingId !== null && current === movingId) throw fail('FOLDER_CYCLE');
    if (seen.has(current)) throw fail('FOLDER_CYCLE');
    depth += 1;
    if (depth > MAX_FOLDER_DEPTH) throw fail('FOLDER_TOO_DEEP');
    seen.add(current);
    const row = await loadFolder(sql, tenantId, current);
    if (!row) throw fail('FOLDER_NOT_FOUND');
    current = row.parent_id;
  }
  return depth;
}

/** Height of the deepest descendant. A leaf is 0. Breadth is not capped. */
async function assertSubtreeFits(
  sql: Sql,
  tenantId: string,
  rootId: string,
  room: number,
): Promise<void> {
  let height = 0;
  let frontier = [rootId];
  const seen = new Set<string>([rootId]);
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const id of frontier) {
      const rows = await sql.all<{ id: string }>(
        `SELECT id FROM filevora_folders WHERE tenant_id = ? AND parent_id = ?`,
        [tenantId, id],
      );
      for (const row of rows) {
        if (seen.has(row.id)) throw fail('FOLDER_CYCLE');
        seen.add(row.id);
        next.push(row.id);
      }
    }
    if (next.length === 0) return;
    height += 1;
    if (height > room || height > MAX_FOLDER_DEPTH) {
      throw fail('FOLDER_TOO_DEEP');
    }
    frontier = next;
  }
}

/**
 * Depth of the node being placed is ancestors + itself. Create has subtree
 * height 0. Move adds the height of the deepest descendant.
 */
async function assertCanPlace(
  sql: Sql,
  tenantId: string,
  parentId: string | null,
  movingId: string | null,
): Promise<void> {
  const parentDepth =
    parentId === null
      ? 0
      : await ancestorDepth(sql, tenantId, parentId, movingId);
  const placed = parentDepth + 1;
  if (placed > MAX_FOLDER_DEPTH) throw fail('FOLDER_TOO_DEEP');
  if (movingId === null) return;
  await assertSubtreeFits(sql, tenantId, movingId, MAX_FOLDER_DEPTH - placed);
}

async function recordFolderEvent(
  sql: Sql,
  config: ResolvedConfig,
  ctx: RequestContext,
  type:
    | 'folder.created'
    | 'folder.renamed'
    | 'folder.moved'
    | 'folder.deleted'
    | 'folder.trashed'
    | 'folder.restored',
  payload: { folderId: string; parentId?: string | null },
): Promise<void> {
  await recordSystemEventRow(sql, config, {
    tenantId: tenantIdOf(ctx),
    fileId: null,
    type,
    payload,
    actor: ctx.principal.id,
    webhook: false,
    deferWake: true,
  });
}

async function wakeFolderEvent(
  config: ResolvedConfig,
  ctx: RequestContext,
): Promise<void> {
  await publishCommittedWake(config, tenantIdOf(ctx));
}

export async function createFolder(
  config: ResolvedConfig,
  open: OpenSql,
  input: { name: string; parentId?: string | null },
  ctx: RequestContext,
): Promise<FolderRecord> {
  requireFolders(config);
  await authorizeFolder(ctx, 'folder.create');
  const name = assertFolderName(input.name);
  const parentId = optionalParent(input.parentId);
  const tenantId = tenantIdOf(ctx);
  const id = createId('fld');
  const sql = await open();
  const record = await sql.transaction(async () => {
    await lockFolderParent(sql, tenantId, parentId);
    await assertCanPlace(sql, tenantId, parentId, null);
    await assertSiblingNameFree(sql, tenantId, parentId, name, id);
    const now = nowIso();
    await sql.run(
      `INSERT INTO filevora_folders
        (id, tenant_id, parent_id, name, created_at, updated_at, trashed_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      [id, tenantId, parentId, name, now, now],
    );
    const row = await loadFolder(sql, tenantId, id);
    if (!row) throw fail('FOLDER_NOT_FOUND');
    await recordFolderEvent(sql, config, ctx, 'folder.created', {
      folderId: id,
      parentId,
    });
    return toFolderRecord(row);
  });
  await wakeFolderEvent(config, ctx);
  return record;
}

export async function listFolders(
  config: ResolvedConfig,
  open: OpenSql,
  input: ListFoldersInput,
  ctx: RequestContext,
): Promise<Page<FolderRecord>> {
  requireFolders(config);
  await authorizeFolder(ctx, 'folder.list');
  const query = parseFolderList(input);
  const tenantId = tenantIdOf(ctx);
  const sql = await open();
  if (query.parentId !== null) {
    const parent = await loadFolder(sql, tenantId, query.parentId);
    if (!parent) throw fail('FOLDER_NOT_FOUND');
  }
  const filters = ['tenant_id = ?'];
  const params: unknown[] = [tenantId];
  if (query.parentId === null) {
    filters.push('parent_id IS NULL');
  } else {
    filters.push('parent_id = ?');
    params.push(query.parentId);
  }
  if (query.trashed === 'exclude') filters.push('trashed_at IS NULL');
  if (query.trashed === 'only') filters.push('trashed_at IS NOT NULL');
  if (query.cursor) {
    filters.push('(name > ? OR (name = ? AND id > ?))');
    params.push(query.cursor.value, query.cursor.value, query.cursor.id);
  }
  params.push(query.limit + 1);
  const rows = await sql.all<FolderRow>(
    `SELECT ${FOLDER_COLUMNS} FROM filevora_folders
     WHERE ${filters.join(' AND ')}
     ORDER BY name ASC, id ASC
     LIMIT ?`,
    params,
  );
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  const nextCursor =
    rows.length > query.limit && last
      ? encodeParentListCursor(query.token, last.name, last.id)
      : null;
  return { items: page.map(toFolderRecord), nextCursor };
}

export async function renameFolder(
  config: ResolvedConfig,
  open: OpenSql,
  id: string,
  input: { name: string },
  ctx: RequestContext,
): Promise<FolderRecord> {
  requireFolders(config);
  await authorizeFolder(ctx, 'folder.rename');
  const name = assertFolderName(input.name);
  const tenantId = tenantIdOf(ctx);
  const sql = await open();
  const record = await sql.transaction(async () => {
    let current = await loadFolder(sql, tenantId, id);
    if (!current) throw fail('FOLDER_NOT_FOUND');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await lockFolderParent(sql, tenantId, current.parent_id);
      const latest = await loadFolder(sql, tenantId, id);
      if (!latest) throw fail('FOLDER_NOT_FOUND');
      if (latest.parent_id === current.parent_id) {
        current = latest;
        break;
      }
      current = latest;
      if (attempt === 2) throw fail('FOLDER_NOT_FOUND');
    }
    await assertSiblingNameFree(
      sql,
      tenantId,
      current.parent_id,
      name,
      current.id,
    );
    const now = nowIso();
    await sql.run(
      `UPDATE filevora_folders SET name = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ?`,
      [name, now, current.id, tenantId],
    );
    const row = await loadFolder(sql, tenantId, current.id);
    if (!row) throw fail('FOLDER_NOT_FOUND');
    await recordFolderEvent(sql, config, ctx, 'folder.renamed', {
      folderId: row.id,
    });
    return toFolderRecord(row);
  });
  await wakeFolderEvent(config, ctx);
  return record;
}

export async function moveFolder(
  config: ResolvedConfig,
  open: OpenSql,
  id: string,
  input: { parentId: string | null },
  ctx: RequestContext,
): Promise<FolderRecord> {
  requireFolders(config);
  await authorizeFolder(ctx, 'folder.move');
  const parentId = requiredParent(input.parentId);
  const tenantId = tenantIdOf(ctx);
  const sql = await open();
  const record = await sql.transaction(async () => {
    await lockFolderTree(sql, tenantId);
    await lockFolderParent(sql, tenantId, parentId);
    const current = await loadFolder(sql, tenantId, id);
    if (!current) throw fail('FOLDER_NOT_FOUND');
    await assertCanPlace(sql, tenantId, parentId, current.id);
    await assertSiblingNameFree(
      sql,
      tenantId,
      parentId,
      current.name,
      current.id,
    );
    const now = nowIso();
    await sql.run(
      `UPDATE filevora_folders SET parent_id = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ?`,
      [parentId, now, current.id, tenantId],
    );
    const row = await loadFolder(sql, tenantId, current.id);
    if (!row) throw fail('FOLDER_NOT_FOUND');
    await recordFolderEvent(sql, config, ctx, 'folder.moved', {
      folderId: row.id,
      parentId,
    });
    return toFolderRecord(row);
  });
  await wakeFolderEvent(config, ctx);
  return record;
}

async function matchingCount(
  sql: Sql,
  statement: string,
  params: unknown[],
): Promise<number> {
  const row = await sql.get<{ n: number | string | null }>(statement, params);
  return Number(row?.n ?? 0);
}

/**
 * A child folder that would share a name with a folder already at the
 * destination is `FOLDER_NAME_TAKEN`. The folder being deleted is excluded,
 * so a child may keep that name. Nothing is written when this throws.
 */
async function assertReattachNamesFree(
  sql: Sql,
  tenantId: string,
  folderId: string,
  parentId: string | null,
): Promise<void> {
  const children = await sql.all<{ id: string; name: string }>(
    `SELECT id, name FROM filevora_folders
     WHERE tenant_id = ? AND parent_id = ?`,
    [tenantId, folderId],
  );
  const seen = new Set<string>();
  for (const child of children) {
    if (seen.has(child.name)) throw fail('FOLDER_NAME_TAKEN');
    seen.add(child.name);
    await assertSiblingNameFree(sql, tenantId, parentId, child.name, folderId);
  }
}

/**
 * Permanently delete one folder. Child files and child folders take its
 * parent (null at the root). Trashed children move too; `trashed_at` stays.
 * A child folder name that is already used at the destination refuses the
 * delete and writes nothing. Ignores `FILEVORA_TRASH_ENABLED`. Does not
 * delete bytes, versions, embeddings, or file rows.
 */
export async function deleteFolder(
  config: ResolvedConfig,
  open: OpenSql,
  id: string,
  ctx: RequestContext,
): Promise<DeleteFolderResult> {
  requireFolders(config);
  await authorizeFolder(ctx, 'folder.delete');
  const tenantId = tenantIdOf(ctx);
  const sql = await open();
  const result = await sql.transaction(async () => {
    await lockFolderTree(sql, tenantId);
    const folder = await loadFolder(sql, tenantId, id);
    if (!folder) throw fail('FOLDER_NOT_FOUND');
    await lockFolderParent(sql, tenantId, folder.id);
    await lockFolderParent(sql, tenantId, folder.parent_id);
    const now = nowIso();
    const parentId = folder.parent_id;
    await assertReattachNamesFree(sql, tenantId, folder.id, parentId);
    const reattachedFiles = await matchingCount(
      sql,
      `SELECT COUNT(*) AS n FROM files WHERE tenant_id = ? AND parent_id = ?`,
      [tenantId, folder.id],
    );
    await sql.run(
      `UPDATE files SET parent_id = ?, updated_at = ?
       WHERE tenant_id = ? AND parent_id = ?`,
      [parentId, now, tenantId, folder.id],
    );
    const reattachedFolders = await matchingCount(
      sql,
      `SELECT COUNT(*) AS n FROM filevora_folders WHERE tenant_id = ? AND parent_id = ?`,
      [tenantId, folder.id],
    );
    await sql.run(
      `UPDATE filevora_folders SET parent_id = ?, updated_at = ?
       WHERE tenant_id = ? AND parent_id = ?`,
      [parentId, now, tenantId, folder.id],
    );
    await sql.run(
      `DELETE FROM filevora_folders WHERE id = ? AND tenant_id = ?`,
      [folder.id, tenantId],
    );
    const still = await loadFolder(sql, tenantId, folder.id);
    if (still) throw fail('FOLDER_NOT_FOUND');
    await recordFolderEvent(sql, config, ctx, 'folder.deleted', {
      folderId: folder.id,
    });
    return { id: folder.id, reattachedFiles, reattachedFolders };
  });
  await wakeFolderEvent(config, ctx);
  return result;
}

/**
 * Hide one folder. Children keep `parent_id` and are not trashed.
 * Already trashed is a no-op and does not write another event.
 */
export async function trashFolder(
  config: ResolvedConfig,
  open: OpenSql,
  id: string,
  ctx: RequestContext,
): Promise<FolderRecord> {
  requireFolders(config);
  await authorizeFolder(ctx, 'folder.trash');
  const tenantId = tenantIdOf(ctx);
  const sql = await open();
  const outcome = await sql.transaction(async () => {
    const current = await loadFolder(sql, tenantId, id);
    if (!current) throw fail('FOLDER_NOT_FOUND');
    if (current.trashed_at) {
      return { record: toFolderRecord(current), wrote: false };
    }
    const now = nowIso();
    await sql.run(
      `UPDATE filevora_folders SET trashed_at = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND trashed_at IS NULL`,
      [now, now, current.id, tenantId],
    );
    const row = await loadFolder(sql, tenantId, current.id);
    if (!row?.trashed_at) throw fail('FOLDER_NOT_FOUND');
    const wrote = row.trashed_at === now;
    if (wrote) {
      await recordFolderEvent(sql, config, ctx, 'folder.trashed', {
        folderId: row.id,
      });
    }
    return { record: toFolderRecord(row), wrote };
  });
  if (outcome.wrote) await wakeFolderEvent(config, ctx);
  return outcome.record;
}

/**
 * Show one folder again. Children are unchanged.
 * A live folder is a no-op and does not write another event.
 */
export async function restoreFolder(
  config: ResolvedConfig,
  open: OpenSql,
  id: string,
  ctx: RequestContext,
): Promise<FolderRecord> {
  requireFolders(config);
  await authorizeFolder(ctx, 'folder.restore');
  const tenantId = tenantIdOf(ctx);
  const sql = await open();
  const outcome = await sql.transaction(async () => {
    const current = await loadFolder(sql, tenantId, id);
    if (!current) throw fail('FOLDER_NOT_FOUND');
    if (!current.trashed_at) {
      return { record: toFolderRecord(current), wrote: false };
    }
    const now = nowIso();
    await sql.run(
      `UPDATE filevora_folders SET trashed_at = NULL, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND trashed_at IS NOT NULL`,
      [now, current.id, tenantId],
    );
    const row = await loadFolder(sql, tenantId, current.id);
    if (!row || row.trashed_at) throw fail('FOLDER_NOT_FOUND');
    const wrote = row.updated_at === now;
    if (wrote) {
      await recordFolderEvent(sql, config, ctx, 'folder.restored', {
        folderId: row.id,
      });
    }
    return { record: toFolderRecord(row), wrote };
  });
  if (outcome.wrote) await wakeFolderEvent(config, ctx);
  return outcome.record;
}

function parseFolderList(input: ListFoldersInput): ParsedFolderList {
  const parent = input.parent;
  if (
    typeof parent !== 'string' ||
    parent.length === 0 ||
    parent !== parent.trim()
  ) {
    throw fail('LIST_QUERY_INVALID', {
      message: 'parent must be root or a folder id.',
    });
  }
  let parentId: string | null;
  if (parent === 'root') {
    parentId = null;
  } else if (FOLDER_ID.test(parent)) {
    parentId = parent;
  } else {
    throw fail('LIST_QUERY_INVALID', {
      message: 'parent must be root or a folder id.',
    });
  }
  const limit = input.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw fail('LIST_QUERY_INVALID', {
      message: 'limit must be an integer from 1 to 100.',
    });
  }
  let trashed: TrashedListFilter = 'exclude';
  if (input.trashed !== undefined && input.trashed !== '') {
    const value = String(input.trashed).toLowerCase();
    if (!TRASHED_FILTERS.includes(value as TrashedListFilter)) {
      throw fail('LIST_QUERY_INVALID', {
        message: `trashed must be one of ${TRASHED_FILTERS.join(', ')}.`,
      });
    }
    trashed = value as TrashedListFilter;
  }
  return {
    token: parent,
    parentId,
    limit,
    cursor: input.cursor ? decodeListCursor(input.cursor, parent) : null,
    trashed,
  };
}
