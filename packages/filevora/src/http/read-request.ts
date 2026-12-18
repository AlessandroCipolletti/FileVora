import type {
  ArchiveCreateInput,
  BulkExecutionMode,
  BulkInput,
  BulkJobRef,
  BulkListFilter,
  BulkOperation,
  BulkResult,
} from '../types/index.js';
import { fail } from '../errors/error.js';

export function bulkHttpStatus(result: BulkResult | BulkJobRef): number {
  return isBulkJobRef(result) ? 202 : 200;
}

function isBulkJobRef(value: unknown): value is BulkJobRef {
  return (
    !!value &&
    typeof value === 'object' &&
    'jobId' in value &&
    'bulkId' in value &&
    !('items' in value)
  );
}

export function parseBulkInput(
  record: Record<string, unknown>,
  operation: BulkOperation,
  requestId: string,
): BulkInput {
  const fileIds = stringArrayField(record, 'fileIds');
  const filter = listFilterField(record.filter);
  if (fileIds && filter) {
    throw fail('INVALID_CONFIG', {
      message: 'Bulk requests take fileIds or filter, not both.',
      requestId,
    });
  }
  const mode = bulkModeField(record.mode, requestId);
  return {
    operation,
    ...(fileIds ? { fileIds } : {}),
    ...(filter ? { filter } : {}),
    ...(numberField(record, 'expectedCount') !== undefined
      ? { expectedCount: numberField(record, 'expectedCount') }
      : {}),
    ...(record.allowAll === true ? { allowAll: true } : {}),
    ...(mode ? { mode } : {}),
    ...(record.atomic === true ? { atomic: true } : {}),
    ...(stringField(record, 'idempotencyKey')
      ? { idempotencyKey: stringField(record, 'idempotencyKey') }
      : {}),
    ...(stringField(record, 'confirm')
      ? { confirm: stringField(record, 'confirm') }
      : {}),
    ...(record.params &&
    typeof record.params === 'object' &&
    !Array.isArray(record.params)
      ? { params: { ...(record.params as Record<string, unknown>) } }
      : {}),
  };
}

export function parseArchiveInput(
  record: Record<string, unknown>,
): ArchiveCreateInput {
  const fileIds = stringArrayField(record, 'fileIds');
  const filter = listFilterField(record.filter);
  const version = record.version;
  const naming =
    record.naming === 'original' || record.naming === 'id'
      ? record.naming
      : undefined;
  const folders =
    record.folders === 'none' ||
    record.folders === 'kind' ||
    record.folders === 'date'
      ? record.folders
      : undefined;
  const mode =
    record.mode === 'stream' || record.mode === 'prepared'
      ? record.mode
      : undefined;
  return {
    ...(fileIds ? { fileIds } : {}),
    ...(filter ? { filter } : {}),
    ...(numberField(record, 'expectedCount') !== undefined
      ? { expectedCount: numberField(record, 'expectedCount') }
      : {}),
    ...(record.allowAll === true ? { allowAll: true } : {}),
    ...(version !== undefined
      ? { version: version as ArchiveCreateInput['version'] }
      : {}),
    ...(record.strictVersion === true ? { strictVersion: true } : {}),
    ...(naming ? { naming } : {}),
    ...(folders ? { folders } : {}),
    ...(record.includeManifest === true ? { includeManifest: true } : {}),
    ...(stringField(record, 'filename')
      ? { filename: stringField(record, 'filename') }
      : {}),
    ...(mode ? { mode } : {}),
    ...(numberField(record, 'expiresInSeconds') !== undefined
      ? { expiresInSeconds: numberField(record, 'expiresInSeconds') }
      : {}),
  };
}

function bulkModeField(
  value: unknown,
  requestId: string,
): BulkExecutionMode | undefined {
  if (value === undefined) return undefined;
  if (value === 'auto' || value === 'sync' || value === 'async') return value;
  throw fail('INVALID_CONFIG', {
    message: 'Bulk mode must be auto, sync, or async.',
    requestId,
  });
}

function stringArrayField(
  record: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = record[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}

function listFilterField(value: unknown): BulkListFilter | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  return value as BulkListFilter;
}

export function parseRange(header: string): { start: number; end?: number } {
  const match = /^bytes=(\d+)-(\d*)$/.exec(header.trim());
  if (!match?.[1])
    throw fail('INVALID_CONFIG', {
      message: 'The requested byte range is outside the object.',
    });
  return {
    start: Number(match[1]),
    ...(match[2] ? { end: Number(match[2]) } : {}),
  };
}

export function stripBase(pathname: string, basePath: string): string {
  if (!basePath) return pathname;
  if (pathname === basePath) return '/';
  if (pathname.startsWith(`${basePath}/`))
    return pathname.slice(basePath.length);
  return pathname;
}

export async function readBytes(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!request.body) throw fail('UPLOAD_SIZE_MISMATCH');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > maxBytes) throw fail('FILE_TOO_LARGE');
    chunks.push(next.value);
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

export async function readJson(request: Request): Promise<unknown> {
  const bytes = await readBytes(request, 1_000_000);
  if (bytes.byteLength === 0) return {};
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw fail('INVALID_CONFIG', { message: 'The request body is not JSON.' });
  }
}

export function webhookFrom(
  value: unknown,
): { url: string; secret?: string } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.url !== 'string') return undefined;
  return {
    url: record.url,
    ...(typeof record.secret === 'string' ? { secret: record.secret } : {}),
  };
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

export function booleanField(
  record: Record<string, unknown>,
  key: string,
): boolean | undefined {
  if (record[key] === true || record[key] === false) return record[key];
  return undefined;
}

export function stringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  return typeof record[key] === 'string' ? record[key] : undefined;
}

/** Omitted stays undefined. Null is the root. Any other set value is rejected later. */
export function optionalParentId(
  record: Record<string, unknown>,
): string | null | undefined {
  if (!Object.hasOwn(record, 'parentId')) return undefined;
  const value = record.parentId;
  if (value === null || typeof value === 'string') return value;
  return '';
}

/** Spread onto a create body. `tenantId` and `ownerId` on the body are ignored. */
export function parentInput(
  record: Record<string, unknown>,
): { parentId: string | null } | Record<string, never> {
  const parentId = optionalParentId(record);
  if (parentId === undefined) return {};
  return { parentId };
}

/**
 * Move body. Missing, blank, or a non-string is an empty id so the service
 * returns `FOLDER_NOT_FOUND`. Null is the root.
 */
export function moveParentBody(record: Record<string, unknown>): string | null {
  if (!Object.hasOwn(record, 'parentId')) return '';
  const value = record.parentId;
  if (value === null) return null;
  if (typeof value === 'string') return value;
  return '';
}

function queryInteger(
  params: URLSearchParams,
  name: string,
): number | undefined {
  const value = params.get(name);
  if (value === null || value === '') return undefined;
  if (!/^-?\d+$/.test(value)) return Number.NaN;
  return Number(value);
}

/** `GET /folders`. `parseFolderList` rejects a missing parent. */
export function folderListQuery(params: URLSearchParams): {
  parent: string;
  limit?: number;
  cursor?: string;
  trashed?: string;
} {
  const limit = queryInteger(params, 'limit');
  const cursor = params.get('cursor');
  const trashed = params.get('trashed');
  return {
    parent: params.get('parent') ?? '',
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor ? { cursor } : {}),
    ...(trashed ? { trashed } : {}),
  };
}

/** `GET /folders/contents`. Omitting `parent` is the root. */
export function folderContentsQuery(params: URLSearchParams): {
  parent?: string;
  page?: number;
  limit?: number;
  trashed?: string;
} {
  const parent = params.get('parent');
  const page = queryInteger(params, 'page');
  const limit = queryInteger(params, 'limit');
  const trashed = params.get('trashed');
  return {
    ...(parent !== null ? { parent } : {}),
    ...(page !== undefined ? { page } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(trashed ? { trashed } : {}),
  };
}

export function attrsField(
  record: Record<string, unknown>,
): Record<string, string> | undefined {
  const value = record.attrs ?? record.metadata;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const attrs: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') attrs[key] = item;
  }
  return attrs;
}

export function tagList(
  value: unknown,
): Array<{ tag: string; category?: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const record = item as { tag?: unknown; category?: unknown };
    if (typeof record.tag !== 'string') return [];
    return [
      {
        tag: record.tag,
        ...(typeof record.category === 'string'
          ? { category: record.category }
          : {}),
      },
    ];
  });
}

export function numberField(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  return typeof record[key] === 'number' ? record[key] : undefined;
}
