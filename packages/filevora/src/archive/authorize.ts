import { fail, isFileSdkError } from '../errors/error.js';
import type { RequestContext } from '../server/request-context.js';
import type {
  AuthorizeMany,
  FileOperation,
  FileRecord,
} from '../types/index.js';

const CHUNK = 100;

async function loadForAuth(
  load: (fileId: string) => Promise<FileRecord | undefined>,
  fileId: string,
): Promise<FileRecord | undefined> {
  try {
    return await load(fileId);
  } catch (error) {
    if (isFileSdkError(error) && error.code === 'FILE_NOT_FOUND') {
      return undefined;
    }
    throw error;
  }
}

/** Whole-request gate for archive mint/read/cancel. */
export async function assertArchiveOperationAuthorized(
  ctx: RequestContext,
  operation: Extract<
    FileOperation,
    'archive.create' | 'archive.read' | 'archive.cancel'
  >,
): Promise<void> {
  if (!ctx.authorize) return;
  const allowed = await ctx.authorize({
    principal: ctx.principal,
    operation,
    file: null,
  });
  if (!allowed) throw fail('FORBIDDEN');
}

/** File ids denied for `file.read` during archive mint. */
export async function deniedArchiveItems(
  ctx: RequestContext,
  fileIds: string[],
  load: (fileId: string) => Promise<FileRecord | undefined>,
): Promise<Set<string>> {
  if (!ctx.authorize && !ctx.authorizeMany) return new Set();
  const records: FileRecord[] = [];
  for (const fileId of fileIds) {
    const record = await loadForAuth(load, fileId);
    if (record) records.push(record);
  }
  if (records.length === 0) return new Set();
  const operation: FileOperation = 'file.read';
  if (ctx.authorizeMany) {
    const denied = new Set<string>();
    const authorizeMany = ctx.authorizeMany as AuthorizeMany;
    for (let i = 0; i < records.length; i += CHUNK) {
      const chunk = records.slice(i, i + CHUNK);
      const decisions = await authorizeMany({
        principal: ctx.principal,
        operation,
        files: chunk,
      });
      for (const record of chunk) {
        if (decisions[record.id] !== true) denied.add(record.id);
      }
    }
    return denied;
  }
  const denied = new Set<string>();
  const authorize = ctx.authorize!;
  for (const record of records) {
    const allowed = await authorize({
      principal: ctx.principal,
      operation,
      fileId: record.id,
      file: record,
    });
    if (!allowed) denied.add(record.id);
  }
  return denied;
}

/** Per-file read check at stream time for the minting principal. */
export async function isArchiveFileReadable(
  ctx: RequestContext,
  record: FileRecord,
): Promise<boolean> {
  if (!ctx.authorize && !ctx.authorizeMany) return true;
  const operation: FileOperation = 'file.read';
  if (ctx.authorizeMany) {
    const decisions = await ctx.authorizeMany({
      principal: ctx.principal,
      operation,
      files: [record],
    });
    return decisions[record.id] === true;
  }
  return ctx.authorize!({
    principal: ctx.principal,
    operation,
    fileId: record.id,
    file: record,
  });
}
