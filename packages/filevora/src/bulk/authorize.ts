import { fail, isFileSdkError } from '../errors/error.js';
import type { RequestContext } from '../server/request-context.js';
import type {
  AuthorizeMany,
  BulkOperation,
  FileOperation,
  FileRecord,
  Principal,
} from '../types/index.js';
import type { BulkSyncHost } from './engine.js';

const AUTHORIZE_MANY_CHUNK = 100;

export function bulkGateOperation(operation: BulkOperation): FileOperation {
  return `bulk.${operation}` as FileOperation;
}

/** Per-item `authorize` operation for a bulk op (ADR 0040 / route-table parity). */
export function bulkItemAuthorizeOperation(
  operation: BulkOperation,
): FileOperation {
  switch (operation) {
    case 'trash':
      return 'file.trash';
    case 'restore':
      return 'file.restore';
    case 'purge':
      return 'file.purge';
    case 'reprocess':
      return 'files.reprocess';
    default:
      return 'file.visibility';
  }
}

async function loadRecordForAuth(
  host: BulkSyncHost,
  ctx: RequestContext,
  operation: BulkOperation,
  fileId: string,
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

/** Whole-request gate: `bulk.<operation>` with `file: null`. */
export async function assertBulkRequestAuthorized(
  ctx: RequestContext,
  operation: BulkOperation,
): Promise<void> {
  if (!ctx.authorize) return;
  const allowed = await ctx.authorize({
    principal: ctx.principal,
    operation: bulkGateOperation(operation),
    file: null,
  });
  if (!allowed) {
    throw fail('FORBIDDEN');
  }
}

/**
 * File ids denied at per-item authorization. When no hooks are set, returns an
 * empty set (all items proceed to the engine).
 */
export async function deniedBulkItems(
  host: BulkSyncHost,
  ctx: RequestContext,
  operation: BulkOperation,
  fileIds: string[],
): Promise<Set<string>> {
  if (!ctx.authorize && !ctx.authorizeMany) {
    return new Set();
  }
  const itemOp = bulkItemAuthorizeOperation(operation);
  const records: FileRecord[] = [];
  for (const fileId of fileIds) {
    const record = await loadRecordForAuth(host, ctx, operation, fileId);
    if (record) records.push(record);
  }
  if (records.length === 0) return new Set();

  if (ctx.authorizeMany) {
    return deniedFromAuthorizeMany(ctx, itemOp, records);
  }
  return deniedFromAuthorize(ctx, itemOp, records);
}

async function deniedFromAuthorizeMany(
  ctx: RequestContext,
  itemOp: FileOperation,
  records: FileRecord[],
): Promise<Set<string>> {
  const denied = new Set<string>();
  const authorizeMany = ctx.authorizeMany as AuthorizeMany;
  for (let i = 0; i < records.length; i += AUTHORIZE_MANY_CHUNK) {
    const chunk = records.slice(i, i + AUTHORIZE_MANY_CHUNK);
    const decisions = await authorizeMany({
      principal: ctx.principal,
      operation: itemOp,
      files: chunk,
    });
    for (const record of chunk) {
      if (decisions[record.id] !== true) {
        denied.add(record.id);
      }
    }
  }
  return denied;
}

async function deniedFromAuthorize(
  ctx: RequestContext,
  itemOp: FileOperation,
  records: FileRecord[],
): Promise<Set<string>> {
  const denied = new Set<string>();
  const authorize = ctx.authorize!;
  for (const record of records) {
    const allowed = await authorize({
      principal: ctx.principal,
      operation: itemOp,
      fileId: record.id,
      file: record,
    });
    if (!allowed) denied.add(record.id);
  }
  return denied;
}

export type FilesBulkAuthOptions = {
  authorize: (input: {
    principal: Principal;
    operation: FileOperation;
    file?: FileRecord | null;
    request: Request;
  }) => Promise<boolean>;
  authorizeMany?: AuthorizeMany;
};

/** Merge HTTP handler auth hooks into a `RequestContext` for `files.bulk`. */
export function withFilesBulkAuth(
  ctx: RequestContext,
  options: FilesBulkAuthOptions,
  request: Request,
): RequestContext {
  return {
    ...ctx,
    authorize: async (input) => {
      const file =
        input.file ??
        (input.fileId ? ({ id: input.fileId } as FileRecord) : null);
      return options.authorize({
        principal: input.principal,
        operation: input.operation,
        file,
        request,
      });
    },
    authorizeMany: options.authorizeMany
      ? (input) =>
          options.authorizeMany!({
            ...input,
            request,
          })
      : undefined,
  };
}
