import { CORE_ROUTE_SPECS } from './route-specs/core.js';
import { FILE_ROUTE_SPECS } from './route-specs/files.js';
import type { HttpRouteSpec } from './route-spec.js';
import type { BulkOperation, FileOperation } from '../types/index.js';

export type { HttpRouteSpec } from './route-spec.js';

const BULK_HTTP_OPS: ReadonlyArray<{
  segment: string;
  name: string;
  operation: BulkOperation;
}> = [
  { segment: 'trash', name: 'bulk-trash', operation: 'trash' },
  { segment: 'restore', name: 'bulk-restore', operation: 'restore' },
  { segment: 'purge', name: 'bulk-purge', operation: 'purge' },
  { segment: 'tags', name: 'bulk-tags', operation: 'tags' },
  { segment: 'attrs', name: 'bulk-attrs', operation: 'attrs' },
  { segment: 'visibility', name: 'bulk-visibility', operation: 'visibility' },
  { segment: 'favorite', name: 'bulk-favorite', operation: 'favorite' },
  {
    segment: 'library-hidden',
    name: 'bulk-library-hidden',
    operation: 'libraryHidden',
  },
  { segment: 'reprocess', name: 'bulk-reprocess', operation: 'reprocess' },
];

function bulkHttpRoutes(): HttpRouteSpec[] {
  return BULK_HTTP_OPS.map(({ segment, name, operation }) => ({
    method: 'POST' as const,
    path: `/files/bulk/${segment}`,
    name,
    operation: `bulk.${operation}` as FileOperation,
    auth: 'principal' as const,
    request: {
      body: {
        fileIds: 'string[]?',
        filter: 'BulkListFilter?',
        expectedCount: 'number?',
        allowAll: 'boolean?',
        mode: 'auto|sync|async?',
        atomic: 'boolean?',
        idempotencyKey: 'string?',
        confirm: 'string? (purge: permanently-delete)',
        params: 'Record<string, unknown>?',
      },
    },
    response: {
      status: '200 | 202',
      body: 'BulkResult | BulkJobRef',
    },
  }));
}

/** Source of truth for public HTTP routes. The handler and the manifest both read this list. */
export const HTTP_ROUTES: HttpRouteSpec[] = [
  ...CORE_ROUTE_SPECS,
  ...bulkHttpRoutes(),
  ...FILE_ROUTE_SPECS,
];

export interface MatchedRoute {
  operation: FileOperation;
  name: string;
  uploadId?: string;
  fileId?: string;
  folderId?: string;
  jobId?: string;
  bulkId?: string;
  archiveId?: string;
  partNumber?: number;
}

const BULK_ROUTE_OP = new Map(
  BULK_HTTP_OPS.map((item) => [item.name, item.operation] as const),
);

/** Bulk operation for a matched bulk-* route name (1.8.0). */
export function bulkRouteOperation(routeName: string): BulkOperation | null {
  return BULK_ROUTE_OP.get(routeName) ?? null;
}

export function matchRoute(
  method: string,
  pathname: string,
): MatchedRoute | null {
  for (const spec of HTTP_ROUTES) {
    if (spec.method !== method || spec.auth === 'token') continue;
    const params = matchPath(spec.path, pathname);
    if (!params) continue;
    const route: MatchedRoute = {
      operation: spec.operation,
      name: spec.name,
    };
    if (params.uploadId) route.uploadId = params.uploadId;
    if (params.fileId) route.fileId = params.fileId;
    if (params.folderId) route.folderId = params.folderId;
    if (params.jobId) route.jobId = params.jobId;
    if (params.bulkId) route.bulkId = params.bulkId;
    if (params.archiveId) route.archiveId = params.archiveId;
    if (params.partNumber) route.partNumber = Number(params.partNumber);
    return route;
  }
  return null;
}

function matchPath(
  pattern: string,
  pathname: string,
): Record<string, string> | null {
  const patternParts = pattern.split('/').filter(Boolean);
  const pathParts = pathname.split('/').filter(Boolean);
  if (patternParts.length !== pathParts.length) return null;
  const params: Record<string, string> = {};
  for (let index = 0; index < patternParts.length; index += 1) {
    const expected = patternParts[index] ?? '';
    const actual = pathParts[index] ?? '';
    if (expected.startsWith(':')) {
      params[expected.slice(1)] = decodeURIComponent(actual);
      continue;
    }
    if (expected !== actual) return null;
  }
  return params;
}
