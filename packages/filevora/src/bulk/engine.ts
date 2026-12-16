import type { ResolvedConfig } from '../config/load.js';
import { fail, isFileSdkError } from '../errors/error.js';
import type { RequestContext } from '../server/request-context.js';
import { runPool } from '../storage/batch-delete.js';
import type {
  BulkInput,
  BulkItemResult,
  BulkOperation,
  BulkResult,
  FileRecord,
  Visibility,
} from '../types/index.js';
import type { BulkResolvedSelection } from './selection.js';

/** Safe HTTP budget before sync bulk falls back to async (ADR 0040). */
export const BULK_SYNC_TIME_BUDGET_MS = 55_000;

export interface BulkSyncPlan {
  bulkId: string;
  operation: BulkOperation;
  fileIds: string[];
  params: Record<string, unknown>;
  atomic: boolean;
  startedAt: string;
  /** When set, unfinished items throw {@link BulkSyncDeadlineError}. */
  deadlineAt?: number;
  /** Per-item authorization denials (1.8.0). */
  deniedFileIds?: ReadonlySet<string>;
}

/** Thrown when sync bulk exceeds {@link BULK_SYNC_TIME_BUDGET_MS}; carries partial slots. */
export class BulkSyncDeadlineError extends Error {
  readonly partial: BulkItemResult[];

  constructor(partial: BulkItemResult[]) {
    super('Bulk sync exceeded safe time budget.');
    this.name = 'BulkSyncDeadlineError';
    this.partial = partial;
  }
}

export type BulkSyncHost = {
  trash(fileId: string, ctx: RequestContext): Promise<FileRecord>;
  restore(fileId: string, ctx: RequestContext): Promise<FileRecord>;
  purge(fileId: string, ctx: RequestContext): Promise<unknown>;
  addTags(
    fileId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  removeTags(
    fileId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  replaceTags(
    fileId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  patchAttrs(
    fileId: string,
    attrs: Record<string, string>,
    ctx: RequestContext,
    mode?: 'merge' | 'replace',
  ): Promise<FileRecord>;
  setVisibility(
    fileId: string,
    visibility: Visibility,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  setFavorite(
    fileId: string,
    favorite: boolean,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  setLibraryHidden(
    fileId: string,
    hidden: boolean,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  reprocessFile(
    fileId: string,
    options: {
      preset?: string;
      onlyFailed?: boolean;
      describe?: boolean;
      placeholdersOnly?: boolean;
      smartCropOnly?: boolean;
    },
    ctx: RequestContext,
  ): Promise<unknown>;
  get(
    fileId: string,
    ctx: RequestContext,
    opts?: { includeTrashed?: boolean },
  ): Promise<FileRecord>;
};

const DB_ONLY_OPS = new Set<BulkOperation>([
  'tags',
  'attrs',
  'favorite',
  'libraryHidden',
]);

const STORAGE_TOUCHING_OPS = new Set<BulkOperation>([
  'trash',
  'restore',
  'purge',
  'visibility',
  'reprocess',
]);

function tagKey(tag: { tag: string; category?: string }): string {
  return `${tag.category ?? 'subject'}:${tag.tag}`;
}

function manualTags(record: FileRecord): Set<string> {
  return new Set(
    record.tags.map((row) => tagKey({ tag: row.tag, category: row.category })),
  );
}

function attrsEqual(
  a: Record<string, string>,
  b: Record<string, string>,
): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if ((a[key] ?? '') !== (b[key] ?? '')) return false;
  }
  return true;
}

export function assertBulkAtomicAllowed(
  operation: BulkOperation,
  atomic: boolean,
): void {
  if (!atomic) return;
  if (!DB_ONLY_OPS.has(operation)) {
    throw fail('BULK_ATOMIC_REFUSED', { context: { operation } });
  }
}

function bulkConcurrency(
  operation: BulkOperation,
  config: ResolvedConfig,
): number {
  return STORAGE_TOUCHING_OPS.has(operation)
    ? config.bulk.concurrency
    : Math.max(1, config.bulk.concurrency);
}

async function readBefore(
  host: BulkSyncHost,
  fileId: string,
  ctx: RequestContext,
  operation: BulkOperation,
): Promise<FileRecord | undefined> {
  try {
    return await host.get(fileId, ctx, {
      includeTrashed:
        operation === 'restore' ||
        operation === 'purge' ||
        operation === 'trash',
    });
  } catch (error) {
    if (isFileSdkError(error) && error.code === 'FILE_NOT_FOUND') {
      return undefined;
    }
    throw error;
  }
}

function wouldChange(
  operation: BulkOperation,
  before: FileRecord | undefined,
  after: FileRecord,
  params: Record<string, unknown>,
): boolean {
  if (!before) return true;
  switch (operation) {
    case 'trash':
      return !before.trashedAt;
    case 'restore':
      return Boolean(before.trashedAt);
    case 'purge':
      return true;
    case 'tags': {
      const beforeTags = manualTags(before);
      const afterTags = manualTags(after);
      if (params.replace !== undefined) {
        if (beforeTags.size !== afterTags.size) return true;
        for (const key of beforeTags) {
          if (!afterTags.has(key)) return true;
        }
        return false;
      }
      const add = Array.isArray(params.add) ? params.add : [];
      const remove = Array.isArray(params.remove) ? params.remove : [];
      for (const tag of remove) {
        if (beforeTags.has(tagKey(tag as { tag: string; category?: string })))
          return true;
      }
      for (const tag of add) {
        if (!beforeTags.has(tagKey(tag as { tag: string; category?: string })))
          return true;
      }
      return false;
    }
    case 'attrs': {
      const unset = Array.isArray(params.unset)
        ? (params.unset as string[])
        : [];
      const set =
        params.set && typeof params.set === 'object'
          ? (params.set as Record<string, string>)
          : {};
      const projected = { ...before.attrs, ...set };
      for (const key of unset) delete projected[key];
      return !attrsEqual(before.attrs, projected);
    }
    case 'visibility':
      return before.visibility !== after.visibility;
    case 'favorite':
      return Boolean(before.favorited) !== (params.favorite === true);
    case 'libraryHidden':
      return before.libraryHidden !== (params.hidden === true);
    case 'reprocess':
      return true;
    default:
      return true;
  }
}

async function runOneItem(
  host: BulkSyncHost,
  ctx: RequestContext,
  operation: BulkOperation,
  fileId: string,
  params: Record<string, unknown>,
  deniedFileIds?: ReadonlySet<string>,
): Promise<BulkItemResult> {
  if (deniedFileIds?.has(fileId)) {
    return { fileId, ok: false, errorCode: 'FORBIDDEN' };
  }
  const before = await readBefore(host, fileId, ctx, operation);
  try {
    let after: FileRecord | undefined;
    switch (operation) {
      case 'trash':
        after = await host.trash(fileId, ctx);
        break;
      case 'restore':
        after = await host.restore(fileId, ctx);
        break;
      case 'purge':
        await host.purge(fileId, ctx);
        break;
      case 'tags': {
        if (params.replace !== undefined) {
          after = await host.replaceTags(
            fileId,
            Array.isArray(params.replace)
              ? (params.replace as Array<{ tag: string; category?: string }>)
              : [],
            ctx,
          );
        } else {
          if (Array.isArray(params.add) && params.add.length > 0) {
            after = await host.addTags(
              fileId,
              params.add as Array<{ tag: string; category?: string }>,
              ctx,
            );
          }
          if (Array.isArray(params.remove) && params.remove.length > 0) {
            after = await host.removeTags(
              fileId,
              params.remove as Array<{ tag: string; category?: string }>,
              ctx,
            );
          }
          if (!after) {
            after = await host.get(fileId, ctx, { includeTrashed: true });
          }
        }
        break;
      }
      case 'attrs': {
        const unset = Array.isArray(params.unset)
          ? (params.unset as string[])
          : [];
        const set =
          params.set && typeof params.set === 'object'
            ? (params.set as Record<string, string>)
            : {};
        const current = before ?? (await host.get(fileId, ctx));
        const merged = { ...current.attrs, ...set };
        for (const key of unset) delete merged[key];
        after = await host.patchAttrs(fileId, merged, ctx, 'replace');
        break;
      }
      case 'visibility': {
        const visibility = params.visibility;
        if (visibility !== 'public' && visibility !== 'private') {
          throw fail('INVALID_CONFIG', {
            message: 'visibility must be public or private.',
          });
        }
        after = await host.setVisibility(fileId, visibility, ctx);
        break;
      }
      case 'favorite': {
        if (typeof params.favorite !== 'boolean') {
          throw fail('INVALID_CONFIG', {
            message: 'favorite must be a boolean.',
          });
        }
        after = await host.setFavorite(fileId, params.favorite, ctx);
        break;
      }
      case 'libraryHidden': {
        if (typeof params.hidden !== 'boolean') {
          throw fail('INVALID_CONFIG', {
            message: 'hidden must be a boolean.',
          });
        }
        after = await host.setLibraryHidden(fileId, params.hidden, ctx);
        break;
      }
      case 'reprocess':
        await host.reprocessFile(
          fileId,
          {
            ...(typeof params.preset === 'string'
              ? { preset: params.preset }
              : {}),
            ...(params.onlyFailed === true ? { onlyFailed: true } : {}),
            ...(params.describe === true ? { describe: true } : {}),
            ...(params.placeholdersOnly === true
              ? { placeholdersOnly: true }
              : {}),
            ...(params.smartCropOnly === true ? { smartCropOnly: true } : {}),
          },
          ctx,
        );
        break;
      default:
        throw fail('INVALID_CONFIG', {
          message: `Unsupported bulk operation ${operation}.`,
        });
    }
    const changed =
      operation === 'purge'
        ? true
        : after
          ? wouldChange(operation, before, after, params)
          : true;
    return { fileId, ok: true, changed };
  } catch (error) {
    return {
      fileId,
      ok: false,
      errorCode: isFileSdkError(error) ? String(error.code) : 'INVALID_CONFIG',
    };
  }
}

function summarise(items: BulkItemResult[]): {
  succeeded: number;
  failed: number;
  skipped: number;
} {
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;
  for (const item of items) {
    if (item.ok) {
      succeeded += 1;
      if (item.changed === false) skipped += 1;
    } else {
      failed += 1;
    }
  }
  return { succeeded, failed, skipped };
}

async function runBulkSyncAtomic(
  host: BulkSyncHost,
  ctx: RequestContext,
  plan: BulkSyncPlan,
): Promise<BulkItemResult[]> {
  const slots: BulkItemResult[] = [];
  for (const fileId of plan.fileIds) {
    const item = await runOneItem(
      host,
      ctx,
      plan.operation,
      fileId,
      plan.params,
      plan.deniedFileIds,
    );
    slots.push(item);
    if (!item.ok && item.errorCode !== 'FORBIDDEN') {
      throw fail('INVALID_CONFIG', {
        message:
          'Atomic bulk failed on one item; the transaction was rolled back.',
        context: { fileId, errorCode: item.errorCode ?? 'INVALID_CONFIG' },
      });
    }
  }
  return slots;
}

export async function runBulkSync(
  host: BulkSyncHost,
  ctx: RequestContext,
  plan: BulkSyncPlan,
  config: ResolvedConfig,
): Promise<BulkResult> {
  let slots: BulkItemResult[];
  if (plan.atomic) {
    slots = await runBulkSyncAtomic(host, ctx, plan);
  } else {
    slots = plan.fileIds.map((fileId) => ({
      fileId,
      ok: false,
    }));
    const indexed = plan.fileIds.map((fileId, index) => ({ fileId, index }));
    try {
      await runPool(
        indexed,
        bulkConcurrency(plan.operation, config),
        async ({ fileId, index }) => {
          if (plan.deadlineAt !== undefined && Date.now() > plan.deadlineAt) {
            throw new BulkSyncDeadlineError([...slots]);
          }
          slots[index] = await runOneItem(
            host,
            ctx,
            plan.operation,
            fileId,
            plan.params,
            plan.deniedFileIds,
          );
        },
      );
    } catch (error) {
      if (error instanceof BulkSyncDeadlineError) {
        throw error;
      }
      throw error;
    }
  }
  const { succeeded, failed, skipped } = summarise(slots);
  const finishedAt = new Date().toISOString();
  return {
    bulkId: plan.bulkId,
    operation: plan.operation,
    mode: 'sync',
    state: failed > 0 && succeeded === 0 ? 'failed' : 'succeeded',
    total: slots.length,
    succeeded,
    failed,
    skipped,
    items: slots,
    startedAt: plan.startedAt,
    finishedAt,
  };
}

export function parseBulkParams(input: BulkInput): Record<string, unknown> {
  return input.params && typeof input.params === 'object'
    ? { ...input.params }
    : {};
}

export function assertPurgeConfirm(input: BulkInput): void {
  if (input.operation !== 'purge') return;
  if (input.confirm !== 'permanently-delete') {
    throw fail('INVALID_CONFIG', {
      message:
        "Purge requires confirm: 'permanently-delete' on the bulk request.",
    });
  }
}

export function selectionMeta(selection: BulkResolvedSelection): string {
  return JSON.stringify({
    ...selection.selection,
    snapshotAt: selection.snapshotAt,
    count: selection.fileIds.length,
    fileIds: selection.fileIds,
  });
}

/** Resolved id snapshot stored on `filevora_bulk_runs.selection_json`. */
export function parseBulkSelectionFileIds(selectionJson: string): string[] {
  try {
    const parsed = JSON.parse(selectionJson) as { fileIds?: unknown };
    if (Array.isArray(parsed.fileIds)) {
      return parsed.fileIds.filter(
        (id): id is string => typeof id === 'string' && Boolean(id),
      );
    }
  } catch {
    // fall through
  }
  throw fail('INVALID_CONFIG', {
    message: 'Bulk run is missing a resolved file id snapshot.',
  });
}

export function bulkAsyncChunkSize(config: ResolvedConfig): number {
  return Math.min(50, Math.max(4, config.bulk.concurrency));
}

/** Index of the next file id not yet recorded with `ok: true` in `items`. */
export function bulkResumeCursor(
  fileIds: readonly string[],
  items: readonly BulkItemResult[],
): number {
  const ok = new Set(items.filter((row) => row.ok).map((row) => row.fileId));
  for (let index = 0; index < fileIds.length; index += 1) {
    if (!ok.has(fileIds[index]!)) return index;
  }
  return fileIds.length;
}
