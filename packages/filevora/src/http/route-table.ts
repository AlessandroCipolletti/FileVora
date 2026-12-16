import type { BulkOperation, FileOperation } from '../types/index.js';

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

export interface HttpRouteSpec {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  name: string;
  operation: FileOperation;
  auth: 'principal' | 'token';
  experimental?: boolean;
  request: Record<string, unknown>;
  response: Record<string, unknown>;
}

/** Source of truth for public HTTP routes. The handler and the manifest both read this list. */
export const HTTP_ROUTES: HttpRouteSpec[] = [
  {
    method: 'POST',
    path: '/uploads',
    name: 'create-upload',
    operation: 'upload.create',
    auth: 'principal',
    request: {
      body: {
        filename: 'string',
        mimeType: 'string',
        bytes: 'number',
        checksum: 'string?',
        idempotencyKey: 'string?',
        preset: 'string?',
        metadata: 'Record<string, string>?',
        visibility: 'private | public?',
        webhook: '{ url: string, secret?: string }?',
        describe: 'boolean?',
        onDuplicate: 'store | share | return-existing?',
        parentId: 'string | null?',
      },
    },
    response: { status: 201, body: 'Upload plus part URLs' },
  },
  {
    method: 'POST',
    path: '/uploads/direct',
    name: 'direct-upload',
    operation: 'upload.create',
    auth: 'principal',
    request: {
      body: '{ filename, mimeType, bytes, mode?: single|multipart, preset?, attrs?: Record<string, string>, onDuplicate?: store|share|return-existing, parentId?: string | null }',
    },
    response: {
      status: 201,
      body: '{ mode, uploadId, fileId, key, expiresAt, url?, headers?, multipartUploadId?, partSize?, parts? }',
    },
  },
  {
    method: 'POST',
    path: '/uploads/direct/:uploadId/complete',
    name: 'direct-complete',
    operation: 'upload.complete',
    auth: 'principal',
    request: {
      params: { uploadId: 'string' },
      body: '{ parts?: { partNumber, etag }[] }',
    },
    response: { status: 200, body: 'FileRecord' },
  },
  {
    method: 'GET',
    path: '/uploads/:uploadId',
    name: 'get-upload',
    operation: 'upload.read',
    auth: 'principal',
    request: { params: { uploadId: 'string' } },
    response: { status: 200, body: 'Upload' },
  },
  {
    method: 'PUT',
    path: '/uploads/:uploadId/parts/:partNumber',
    name: 'write-part',
    operation: 'upload.write',
    auth: 'principal',
    request: {
      params: { uploadId: 'string', partNumber: 'number' },
      body: 'raw part bytes',
    },
    response: { status: 200, body: '{ etag, partNumber }' },
  },
  {
    method: 'POST',
    path: '/uploads/:uploadId/complete',
    name: 'complete',
    operation: 'upload.complete',
    auth: 'principal',
    request: {
      params: { uploadId: 'string' },
      body: '{ checksum?: string }?',
    },
    response: { status: 200, body: 'FileRecord' },
  },
  {
    method: 'POST',
    path: '/uploads/:uploadId/abort',
    name: 'abort',
    operation: 'upload.abort',
    auth: 'principal',
    request: { params: { uploadId: 'string' } },
    response: { status: 200, body: '{ aborted: true }' },
  },
  {
    method: 'POST',
    path: '/retention/cleanup',
    name: 'cleanup',
    operation: 'retention.run',
    auth: 'principal',
    request: { body: '{ dryRun?: boolean }' },
    response: { status: 200, body: 'CleanupReport' },
  },
  {
    method: 'POST',
    path: '/files/from-url',
    name: 'from-url',
    operation: 'file.import',
    auth: 'principal',
    request: {
      body: {
        url: 'string',
        preset: 'string?',
        visibility: 'private | public?',
        webhook: '{ url: string, secret?: string }?',
        attrs: 'Record<string, string>?',
        onDuplicate: 'store | share | return-existing?',
        parentId: 'string | null?',
      },
    },
    response: { status: 202, body: 'FileRecord' },
  },
  {
    method: 'POST',
    path: '/files/text',
    name: 'create-text',
    operation: 'file.import',
    auth: 'principal',
    request: {
      body: '{ text: string, name?: string, visibility?: public|private, attrs?: Record<string, string>, onDuplicate?: store|share|return-existing, parentId?: string | null }',
    },
    response: { status: 201, body: 'FileRecord' },
  },
  {
    method: 'POST',
    path: '/files/batch',
    name: 'batch',
    operation: 'file.read',
    auth: 'principal',
    request: { body: { fileIds: 'string[]' } },
    response: { status: 200, body: '{ files: FileRecord[] }' },
  },
  {
    method: 'POST',
    path: '/files/trash',
    name: 'trash-many',
    operation: 'file.trash',
    auth: 'principal',
    request: { body: { fileIds: 'string[]' } },
    response: { status: 200, body: 'BatchFileOpResult[]' },
  },
  {
    method: 'POST',
    path: '/files/restore',
    name: 'restore-many',
    operation: 'file.restore',
    auth: 'principal',
    request: { body: { fileIds: 'string[]' } },
    response: { status: 200, body: 'BatchFileOpResult[]' },
  },
  {
    method: 'POST',
    path: '/trash/empty',
    name: 'empty-trash',
    operation: 'trash.empty',
    auth: 'principal',
    request: { body: '{ ownerId?: string, dryRun?: boolean }?' },
    response: { status: 200, body: 'EmptyTrashReport' },
  },
  {
    method: 'GET',
    path: '/usage',
    name: 'usage',
    operation: 'usage.read',
    auth: 'principal',
    request: {
      query: {
        ownerId: 'string?',
        fresh: 'boolean?',
      },
    },
    response: { status: 200, body: 'UsageReport' },
  },
  {
    method: 'GET',
    path: '/jobs',
    name: 'list-jobs',
    operation: 'jobs.read',
    auth: 'principal',
    request: {
      query: {
        state: 'string?',
        type: 'string?',
        fileId: 'string?',
        since: 'iso?',
        limit: 'number?',
        cursor: 'string?',
      },
    },
    response: { status: 200, body: '{ items: JobSummary[], nextCursor }' },
  },
  {
    method: 'POST',
    path: '/jobs/retry',
    name: 'retry-jobs',
    operation: 'jobs.retry.bulk',
    auth: 'principal',
    request: {
      body: {
        state: 'string | string[]?',
        type: 'string?',
        errorCode: 'string?',
        since: 'iso?',
        fileId: 'string?',
        dryRun: 'boolean?',
        limit: 'number?',
      },
    },
    response: { status: 200, body: 'RetryReport' },
  },
  {
    method: 'GET',
    path: '/jobs/:jobId',
    name: 'get-job',
    operation: 'jobs.read',
    auth: 'principal',
    request: { params: { jobId: 'string' } },
    response: { status: 200, body: 'JobSummary | ProcessingJob' },
  },
  {
    method: 'POST',
    path: '/jobs/:jobId/retry',
    name: 'retry-job',
    operation: 'jobs.retry',
    auth: 'principal',
    request: { params: { jobId: 'string' } },
    response: { status: 200, body: 'JobSummary' },
  },
  {
    method: 'POST',
    path: '/jobs/:jobId/cancel',
    name: 'cancel-job',
    operation: 'jobs.cancel',
    auth: 'principal',
    request: { params: { jobId: 'string' } },
    response: { status: 200, body: 'ProcessingJob' },
  },
  {
    method: 'GET',
    path: '/events',
    name: 'list-events',
    operation: 'events.read',
    auth: 'principal',
    request: {
      query: {
        after: 'string?',
        types: 'string?',
        fileId: 'string?',
        limit: 'number?',
        wait: 'number?',
      },
    },
    response: { status: 200, body: 'EventPage' },
  },
  {
    method: 'GET',
    path: '/events/stream',
    name: 'stream-events',
    operation: 'events.read',
    auth: 'principal',
    request: {
      query: {
        after: 'string?',
        types: 'string?',
        fileId: 'string?',
      },
      headers: {
        accept: 'text/event-stream',
        'last-event-id': 'string?',
      },
    },
    response: {
      status: 200,
      body: 'text/event-stream of FilevoraEvent (id = resume cursor)',
    },
  },
  {
    method: 'POST',
    path: '/files/:fileId/reprocess',
    name: 'reprocess',
    operation: 'files.reprocess',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      body: '{ preset?: string, onlyFailed?: boolean, describe?: boolean, placeholdersOnly?: boolean, smartCropOnly?: boolean }?',
    },
    response: { status: 202, body: 'JobSummary' },
  },
  {
    method: 'POST',
    path: '/folders',
    name: 'create-folder',
    operation: 'folder.create',
    auth: 'principal',
    request: {
      body: { name: 'string', parentId: 'string | null?' },
    },
    response: { status: 201, body: 'FolderRecord' },
  },
  {
    method: 'GET',
    path: '/folders/contents',
    name: 'folder-contents',
    operation: 'folder.contents',
    auth: 'principal',
    request: {
      query: {
        parent: 'root | folder id?',
        page: 'number?',
        limit: 'number?',
        trashed: 'exclude|include|only?',
      },
    },
    response: { status: 200, body: 'FolderContents' },
  },
  {
    method: 'GET',
    path: '/folders',
    name: 'list-folders',
    operation: 'folder.list',
    auth: 'principal',
    request: {
      query: {
        parent: 'root | folder id',
        trashed: 'exclude|include|only?',
        limit: 'number?',
        cursor: 'string?',
      },
    },
    response: { status: 200, body: 'Page<FolderRecord>' },
  },
  {
    method: 'PATCH',
    path: '/folders/:folderId/parent',
    name: 'move-folder',
    operation: 'folder.move',
    auth: 'principal',
    request: {
      params: { folderId: 'string' },
      body: '{ parentId: string | null }',
    },
    response: { status: 200, body: 'FolderRecord' },
  },
  {
    method: 'PATCH',
    path: '/folders/:folderId',
    name: 'rename-folder',
    operation: 'folder.rename',
    auth: 'principal',
    request: {
      params: { folderId: 'string' },
      body: '{ name: string }',
    },
    response: { status: 200, body: 'FolderRecord' },
  },
  {
    method: 'DELETE',
    path: '/folders/:folderId',
    name: 'delete-folder',
    operation: 'folder.delete',
    auth: 'principal',
    request: { params: { folderId: 'string' } },
    response: {
      status: 200,
      body: '{ id, reattachedFiles, reattachedFolders }',
    },
  },
  {
    method: 'POST',
    path: '/folders/:folderId/trash',
    name: 'trash-folder',
    operation: 'folder.trash',
    auth: 'principal',
    request: { params: { folderId: 'string' } },
    response: { status: 200, body: 'FolderRecord' },
  },
  {
    method: 'POST',
    path: '/folders/:folderId/restore',
    name: 'restore-folder',
    operation: 'folder.restore',
    auth: 'principal',
    request: { params: { folderId: 'string' } },
    response: { status: 200, body: 'FolderRecord' },
  },
  {
    method: 'GET',
    path: '/files',
    name: 'list',
    operation: 'file.list',
    auth: 'principal',
    request: {
      query: {
        limit: 'number?',
        cursor: 'string?',
        type: 'image|video|document|audio|text?',
        createdFrom: 'iso?',
        createdTo: 'iso?',
        updatedFrom: 'iso?',
        updatedTo: 'iso?',
        tags: 'string?',
        tagsAll: 'string?',
        tagCategory: 'string?',
        q: 'string?',
        mime: 'string?',
        filename: 'string?',
        sizeMin: 'number?',
        sizeMax: 'number?',
        durationMin: 'number?',
        durationMax: 'number?',
        widthMin: 'number?',
        heightMin: 'number?',
        status: 'string?',
        descriptionStatus: 'pending|done|failed?',
        visibility: 'public|private?',
        preset: 'string?',
        hasDescription: 'boolean?',
        favorited: 'boolean?',
        includeHidden: 'boolean?',
        trashed: 'exclude|include|only?',
        sort: 'created|updated|size|filename|trashedAt?',
        order: 'asc|desc?',
        tag: 'string?',
        checksum: 'string? (64-char SHA-256 hex)',
        parent: 'root | folder id?',
      },
    },
    response: { status: 200, body: 'Page<FileRecord>' },
  },
  {
    method: 'GET',
    path: '/files/duplicates',
    name: 'duplicate-report',
    operation: 'dedup.report',
    auth: 'principal',
    request: {
      query: {
        ownerId: 'string?',
        limit: 'number?',
        cursor: 'string?',
      },
    },
    response: {
      status: 200,
      body: 'Page<DuplicateReportGroup>',
    },
  },
  {
    method: 'POST',
    path: '/files/semantic-search',
    name: 'semanticSearch',
    operation: 'file.list',
    auth: 'principal',
    experimental: true,
    request: {
      body: {
        query: 'string (1-2000 chars, any language)',
        type: 'image|video|document|audio | array?',
        createdFrom: 'iso?',
        createdTo: 'iso?',
        updatedFrom: 'iso?',
        updatedTo: 'iso?',
        visibility: 'public|private?',
        mime: 'string?',
        filename: 'string?',
        tags: 'string | string[]?',
        tagsAll: 'string | string[]?',
        tagCategory: 'string?',
        sizeMin: 'number?',
        sizeMax: 'number?',
        widthMin: 'number?',
        heightMin: 'number?',
        durationMin: 'number?',
        durationMax: 'number?',
        status: 'string?',
        preset: 'string?',
        minScore: 'number 0-1?',
        maxResults: 'number 1-1000?',
        limit: 'number 1-100?',
        cursor: 'string?',
      },
    },
    response: {
      status: 200,
      body: '{ items: { score, file: FileRecord }[], nextCursor, meta: { model, dimensions, minScore, maxResults, candidatesScored, capped } }',
    },
  },
  ...bulkHttpRoutes(),
  {
    method: 'POST',
    path: '/files/archive',
    name: 'create-archive',
    operation: 'archive.create',
    auth: 'principal',
    request: {
      body: {
        fileIds: 'string[]?',
        filter: 'BulkListFilter?',
        expectedCount: 'number?',
        allowAll: 'boolean?',
        version: 'ArchiveVersionInput?',
        strictVersion: 'boolean?',
        naming: 'original | id?',
        folders: 'none | kind | date?',
        includeManifest: 'boolean?',
        filename: 'string?',
        mode: 'stream | prepared?',
        expiresInSeconds: 'number?',
      },
    },
    response: { status: 201, body: 'ArchiveGrant' },
  },
  {
    method: 'GET',
    path: '/bulk/:bulkId',
    name: 'get-bulk',
    operation: 'bulk.read',
    auth: 'principal',
    request: { params: { bulkId: 'string' } },
    response: { status: 200, body: 'BulkResult' },
  },
  {
    method: 'GET',
    path: '/archives/:archiveId',
    name: 'get-archive',
    operation: 'archive.read',
    auth: 'principal',
    request: { params: { archiveId: 'string' } },
    response: { status: 200, body: 'ArchiveStatusReport' },
  },
  {
    method: 'POST',
    path: '/archives/:archiveId/cancel',
    name: 'cancel-archive',
    operation: 'archive.cancel',
    auth: 'principal',
    request: { params: { archiveId: 'string' } },
    response: { status: 200, body: 'ArchiveStatusReport' },
  },
  {
    method: 'GET',
    path: '/files/:fileId/duplicates',
    name: 'find-duplicates',
    operation: 'file.read',
    auth: 'principal',
    request: { params: { fileId: 'string' } },
    response: { status: 200, body: '{ files: FileRecord[] }' },
  },
  {
    method: 'GET',
    path: '/files/:fileId',
    name: 'get',
    operation: 'file.read',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      query: { detailed: 'boolean?', trashed: 'include?' },
    },
    response: { status: 200, body: 'FileRecord' },
  },
  {
    method: 'DELETE',
    path: '/files/:fileId',
    name: 'delete',
    operation: 'file.delete',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      query: { permanent: 'boolean?' },
    },
    response: { status: 200, body: '{ deleted: true }' },
  },
  {
    method: 'POST',
    path: '/files/:fileId/trash',
    name: 'trash',
    operation: 'file.trash',
    auth: 'principal',
    request: { params: { fileId: 'string' } },
    response: { status: 200, body: 'FileRecord' },
  },
  {
    method: 'PATCH',
    path: '/files/:fileId/parent',
    name: 'move-file',
    operation: 'file.move',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      body: '{ parentId: string | null }',
    },
    response: { status: 200, body: 'FileRecord' },
  },
  {
    method: 'PATCH',
    path: '/files/:fileId/name',
    name: 'rename-file',
    operation: 'file.rename',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      body: '{ name: string }',
    },
    response: { status: 200, body: 'FileRecord' },
  },
  {
    method: 'PUT',
    path: '/files/:fileId/focus',
    name: 'set-focus',
    operation: 'file.focus',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      body: '{ x: number, y: number } | null',
    },
    response: { status: 200, body: 'FileRecord' },
  },
  {
    method: 'POST',
    path: '/files/:fileId/restore',
    name: 'restore',
    operation: 'file.restore',
    auth: 'principal',
    request: { params: { fileId: 'string' } },
    response: { status: 200, body: 'FileRecord' },
  },
  {
    method: 'POST',
    path: '/files/:fileId/purge',
    name: 'purge',
    operation: 'file.purge',
    auth: 'principal',
    request: { params: { fileId: 'string' } },
    response: { status: 200, body: '{ purged: true }' },
  },
  {
    method: 'GET',
    path: '/files/:fileId/versions',
    name: 'versions',
    operation: 'delivery.sign',
    auth: 'principal',
    request: { params: { fileId: 'string' } },
    response: { status: 200, body: 'DeliveryResult' },
  },
  {
    method: 'POST',
    path: '/files/merge-pdf',
    name: 'pdf-merge',
    operation: 'process.request',
    auth: 'principal',
    request: { body: '{ fileIds: string[], parentId?: string | null }' },
    response: { status: 202, body: '{ fileId, jobId, sourceFileIds }' },
  },
  {
    method: 'POST',
    path: '/files/:fileId/split',
    name: 'pdf-split',
    operation: 'process.request',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      body: '{ ranges: number[][], parentId?: string | null }',
    },
    response: { status: 202, body: '{ sourceFileId, fileIds, jobId }' },
  },
  {
    method: 'POST',
    path: '/files/:fileId/describe',
    name: 'describe',
    operation: 'process.request',
    auth: 'principal',
    request: { params: { fileId: 'string' } },
    response: { status: 202, body: 'FileRecord with description' },
  },
  {
    method: 'POST',
    path: '/files/:fileId/transform',
    name: 'transform',
    operation: 'process.request',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      body: '{ preset?: string, replace?: boolean, operations?: FileTransformOperation[], webhook?: { url, secret? } }',
    },
    response: {
      status: 202,
      body: '{ launched, jobId, fileId, sourceFileId, replace }',
    },
  },
  {
    method: 'GET',
    path: '/files/:fileId/progress',
    name: 'progress',
    operation: 'job.read',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      headers: { accept: 'application/json | text/event-stream' },
    },
    response: { status: 200, body: 'ProgressEvent' },
  },
  {
    method: 'POST',
    path: '/files/:fileId/delivery',
    name: 'delivery',
    operation: 'delivery.sign',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      body: '{ expiresInSeconds?: number }?',
    },
    response: { status: 200, body: 'DeliveryResult' },
  },
  {
    method: 'PATCH',
    path: '/files/:fileId/attrs',
    name: 'patch-attrs',
    operation: 'file.visibility',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      body: '{ attrs: Record<string, string> }',
    },
    response: { status: 200, body: 'FileRecord' },
  },
  {
    method: 'PUT',
    path: '/files/:fileId/attrs',
    name: 'replace-attrs',
    operation: 'file.visibility',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      body: '{ attrs: Record<string, string> }',
    },
    response: { status: 200, body: 'FileRecord' },
  },
  {
    method: 'PUT',
    path: '/files/:fileId/tags',
    name: 'replace-tags',
    operation: 'file.visibility',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      body: '{ tags: { tag: string, category?: string }[] }',
    },
    response: { status: 200, body: 'FileRecord' },
  },
  {
    method: 'POST',
    path: '/files/:fileId/tags',
    name: 'add-tags',
    operation: 'file.visibility',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      body: '{ tags: { tag: string, category?: string }[] }',
    },
    response: { status: 200, body: 'FileRecord' },
  },
  {
    method: 'DELETE',
    path: '/files/:fileId/tags',
    name: 'remove-tags',
    operation: 'file.visibility',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      body: '{ tags: { tag: string, category?: string }[] }',
    },
    response: { status: 200, body: 'FileRecord' },
  },
  {
    method: 'PUT',
    path: '/files/:fileId/favorite',
    name: 'favorite',
    operation: 'file.visibility',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      body: '{ favorite: boolean }',
    },
    response: { status: 200, body: 'FileRecord' },
  },
  {
    method: 'PUT',
    path: '/files/:fileId/library-hidden',
    name: 'library-hidden',
    operation: 'file.visibility',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      body: '{ hidden: boolean }',
    },
    response: { status: 200, body: 'FileRecord' },
  },
  {
    method: 'POST',
    path: '/files/:fileId/proxy',
    name: 'proxy',
    operation: 'delivery.sign',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      body: '{ version?: string, expiresIn?: number }',
    },
    response: { status: 200, body: '{ url, expiresAt }' },
  },
  {
    method: 'POST',
    path: '/files/:fileId/download-ticket',
    name: 'download-ticket',
    operation: 'delivery.sign',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      body: '{ version?: string, filename?: string, expiresIn?: number }',
    },
    response: { status: 200, body: '{ url, expiresAt }' },
  },
  {
    method: 'PUT',
    path: '/files/:fileId/visibility',
    name: 'visibility',
    operation: 'file.visibility',
    auth: 'principal',
    request: {
      params: { fileId: 'string' },
      body: '{ visibility: "public" | "private" }',
    },
    response: { status: 200, body: 'FileRecord' },
  },
  {
    method: 'POST',
    path: '/files/:fileId/revoke-urls',
    name: 'revoke-urls',
    operation: 'delivery.revoke',
    auth: 'principal',
    request: { params: { fileId: 'string' } },
    response: { status: 200, body: '{ fileId, revoked: true }' },
  },
  {
    method: 'GET',
    path: '/content/hls/:token/:hlsPath',
    name: 'hls-content',
    operation: 'delivery.sign',
    auth: 'token',
    experimental: true,
    request: {
      params: {
        token: 'string (package-scoped HLS token from files.getHlsUrl)',
        hlsPath:
          'allowlisted package sub-path; may contain one "/": master.m3u8 | {rendition}/index.m3u8 | {rendition}/init_N.mp4 | {rendition}/seg_NNNNN.m4s|ts',
      },
      headers: { range: 'bytes=start-end? (segments, proxy mode)' },
    },
    response: {
      status: 200,
      body: 'playlist or segment bytes; 302 to a presigned URL for segments in redirect mode; 206 for Range',
    },
  },
  {
    method: 'GET',
    path: '/public/:fileId/hls/:hlsPath',
    name: 'hls-public',
    operation: 'delivery.sign',
    auth: 'token',
    experimental: true,
    request: {
      params: {
        fileId: 'string',
        hlsPath:
          'allowlisted package sub-path; may contain one "/" (same as /content/hls/:token/:hlsPath)',
      },
      headers: { range: 'bytes=start-end? (segments, proxy mode)' },
    },
    response: {
      status: 200,
      body: 'playlist or segment bytes of a public file; 302 to a presigned URL for segments in redirect mode; 206 for Range',
    },
  },
  {
    method: 'GET',
    path: '/public/:fileId/:version',
    name: 'public-content',
    operation: 'delivery.sign',
    auth: 'token',
    request: { params: { fileId: 'string', version: 'string' } },
    response: { status: 200, body: 'file bytes' },
  },
  {
    method: 'GET',
    path: '/content/archive/:token',
    name: 'archive-content',
    operation: 'delivery.sign',
    auth: 'token',
    request: { params: { token: 'string' } },
    response: { status: 200, body: 'application/zip bytes' },
  },
  {
    method: 'GET',
    path: '/content/:token',
    name: 'content',
    operation: 'delivery.sign',
    auth: 'token',
    request: { params: { token: 'string' } },
    response: { status: 200, body: 'file bytes' },
  },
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
