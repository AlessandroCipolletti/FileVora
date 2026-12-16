import { Readable } from 'node:stream';
import { createRequestId, fail, isFileSdkError } from '../errors/error.js';
import { safeDownloadName } from '../security/delivery.js';
import type { Files, TransformRequest } from '../server/index.js';
import { parseListSearchParams } from '../server/list-query.js';
import { statusClass } from '../telemetry/attributes.js';
import {
  NOOP_SPAN,
  NOOP_TELEMETRY,
  telemetryFor,
  type Telemetry,
  type TelemetryDeliveryKind,
  type TelemetrySpan,
} from '../telemetry/index.js';
import { withFilesBulkAuth } from '../bulk/authorize.js';
import {
  bulkRouteOperation,
  HTTP_ROUTES,
  matchRoute,
  type MatchedRoute,
} from './route-table.js';
import {
  isDeduplicatedCreateUpload,
  type ArchiveCreateInput,
  type AuthorizeMany,
  type BulkExecutionMode,
  type BulkInput,
  type BulkJobRef,
  type BulkResult,
  type BulkListFilter,
  type BulkOperation,
  type FileOperation,
  type FileRecord,
  type HlsDeliveryResult,
  type Principal,
  type SemanticSearchFilesInput,
  type UploadPolicy,
  type Visibility,
} from '../types/index.js';

export { handleNodeRequest } from './node.js';

export interface FilesHandlerOptions {
  files: Files;
  /** Required. Return null when the request has no application session. */
  authenticate: (request: Request) => Promise<Principal | null>;
  /** Required. Called for every operation except a signed content token fetch. */
  authorize: (input: {
    principal: Principal;
    operation: FileOperation;
    file?: FileRecord | null;
    request: Request;
  }) => Promise<boolean>;
  /**
   * Optional batch authorization for bulk and archive selection (1.8.0). When
   * set, the bulk engine calls this for per-file decisions instead of many
   * per-item `authorize` calls.
   */
  authorizeMany?: AuthorizeMany;
  /** Required. Server-owned limits. Browser fields named ownerId or tenantId are ignored. */
  policy: (input: {
    principal: Principal;
    request: Request;
  }) => Promise<UploadPolicy>;
  /** Path prefix stripped before routing, for example `/api/files`. */
  basePath?: string;
  /**
   * When set, GET of this path returns doctor JSON without authentication.
   * `true` uses `/health`.
   */
  health?: boolean | { path?: string };
  /**
   * Opt-in gate for `POST /retention/cleanup`. Defaults to `false`, which returns
   * 403 FORBIDDEN even when `authorize` would allow `retention.run`.
   *
   * `POST /trash/empty` has no equivalent handler flag — gate it in `authorize`
   * with `operation === 'trash.empty'` (typically admins only). Optional body
   * `ownerId` narrows the purge; `dryRun` counts without deleting.
   */
  allowRetentionCleanup?: boolean;
}

/**
 * Framework-neutral HTTP adapter. The host authenticates the user.
 * Filevora does not issue accounts or API keys.
 *
 * Browser JSON fields named `ownerId` or `tenantId` are ignored.
 */
export function createFilesHandler(
  options: FilesHandlerOptions,
): (request: Request) => Promise<Response> {
  if (
    !options?.files ||
    typeof options.authenticate !== 'function' ||
    typeof options.authorize !== 'function'
  ) {
    throw fail('INVALID_CONFIG', {
      message:
        'createFilesHandler requires files, authenticate, and authorize.',
    });
  }
  if (typeof options.policy !== 'function') {
    throw fail('INVALID_CONFIG', {
      message: 'createFilesHandler requires a policy callback.',
    });
  }
  const basePath = (options.basePath ?? '').replace(/\/$/, '');
  const tel = handlerTelemetry(options.files);
  // `http.route` templates, built once per handler (route names are unique).
  const routeTemplates = new Map<string, string>(
    HTTP_ROUTES.map((spec) => [spec.name, `${basePath}${spec.path}`]),
  );
  /** `http.route` for a token route, on the host's span. */
  const setRoute = (name: string) => {
    const template = routeTemplates.get(name);
    if (template) tel.setHttpRoute(template);
  };

  return async (request) => {
    const requestId = createRequestId();
    // Delivery route being served, for `filevora.delivery.count` of an error
    // response (set only with telemetry on).
    let delivery: TelemetryDeliveryKind | undefined;
    try {
      const url = new URL(request.url);
      const pathname = stripBase(url.pathname, basePath);
      const healthPath =
        options.health === true
          ? '/health'
          : options.health
            ? (options.health.path ?? '/health')
            : '';
      if (healthPath && request.method === 'GET' && pathname === healthPath) {
        const report = await options.files.doctor();
        return json(report, report.ok ? 200 : 503, requestId);
      }
      // Experimental HLS routes, checked before the `/content/` catch-all and
      // the 3-segment `/public/:fileId/:version` route.
      // Telemetry (ADR 0037, D8/D14): every token route sets `http.route` to
      // its template (never the raw path, which carries the token) and runs
      // in one `filevora.delivery.serve` span. HLS segment and init requests
      // run with Filevora spans suppressed unless `segmentSpans` is on.
      // With telemetry off each branch calls its sender directly.
      if (request.method === 'GET' || request.method === 'HEAD') {
        if (pathname.startsWith('/content/hls/')) {
          const match = HLS_PRIVATE_RE.exec(pathname);
          const token = match?.[1];
          const subPath = match?.[2];
          if (tel.active) {
            setRoute('hls-content');
            delivery = hlsKind(subPath ?? '');
          }
          if (!token || !subPath || url.search) throw hlsNotFound();
          if (!tel.active) {
            return await sendHlsPrivate(
              options.files,
              token,
              subPath,
              request,
              requestId,
            );
          }
          const kind = hlsKind(subPath);
          if (kind === 'hls_segment' && !tel.settings.segmentSpans) {
            return delivered(
              tel,
              kind,
              request,
              await tel.suppressed(() =>
                sendHlsPrivate(
                  options.files,
                  token,
                  subPath,
                  request,
                  requestId,
                ),
              ),
            );
          }
          return delivered(
            tel,
            kind,
            request,
            await served(tel, 'hls-content', kind, null, () =>
              sendHlsPrivate(options.files, token, subPath, request, requestId),
            ),
          );
        }
        const publicHls = HLS_PUBLIC_RE.exec(pathname);
        if (publicHls?.[1]) {
          const subPath = publicHls[2];
          if (tel.active) {
            setRoute('hls-public');
            delivery = hlsKind(subPath ?? '');
          }
          const fileId = decodeURIComponent(publicHls[1]);
          if (!subPath || url.search) throw hlsNotFound();
          if (!tel.active) {
            return await sendHlsPublic(
              options.files,
              fileId,
              subPath,
              request,
              requestId,
            );
          }
          const kind = hlsKind(subPath);
          if (kind === 'hls_segment' && !tel.settings.segmentSpans) {
            return delivered(
              tel,
              kind,
              request,
              await tel.suppressed(() =>
                sendHlsPublic(
                  options.files,
                  fileId,
                  subPath,
                  request,
                  requestId,
                ),
              ),
            );
          }
          return delivered(
            tel,
            kind,
            request,
            await served(tel, 'hls-public', kind, fileId, () =>
              sendHlsPublic(options.files, fileId, subPath, request, requestId),
            ),
          );
        }
      }
      const content = HTTP_ROUTES.find((route) => route.name === 'content');
      if (
        content &&
        request.method === content.method &&
        pathname.startsWith('/content/archive/')
      ) {
        const token = decodeURIComponent(
          pathname.slice('/content/archive/'.length),
        );
        if (!token || token.includes('/') || url.search) {
          throw fail('NOT_FOUND', { requestId });
        }
        if (!tel.active) {
          return await sendArchive(options.files, token, request, requestId);
        }
        setRoute('archive-content');
        delivery = 'content';
        return delivered(
          tel,
          'content',
          request,
          await served(tel, 'archive-content', 'content', null, () =>
            sendArchive(options.files, token, request, requestId),
          ),
        );
      }
      if (
        content &&
        request.method === content.method &&
        pathname.startsWith('/content/')
      ) {
        const token = pathname.slice('/content/'.length);
        if (!tel.active) {
          return await sendContent(options.files, token, request, requestId);
        }
        setRoute('content');
        delivery = 'content';
        // The service sets the file id after verifying the token, and turns
        // the kind into `proxy` for an inline (proxy) token.
        return delivered(
          tel,
          'content',
          request,
          await served(tel, 'content', 'content', null, () =>
            sendContent(options.files, token, request, requestId),
          ),
        );
      }
      const publicMatch = /^\/public\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (request.method === 'GET' && publicMatch?.[1] && publicMatch[2]) {
        const fileId = decodeURIComponent(publicMatch[1]);
        const version = decodeURIComponent(publicMatch[2]);
        if (!tel.active) {
          return await sendPublicOrHls(
            options.files,
            fileId,
            version,
            request,
            requestId,
            NOOP_SPAN,
          );
        }
        setRoute('public-content');
        delivery = 'public';
        return delivered(
          tel,
          'public',
          request,
          await served(tel, 'public-content', 'public', fileId, (span) =>
            sendPublicOrHls(
              options.files,
              fileId,
              version,
              request,
              requestId,
              span,
            ),
          ),
        );
      }
      const principal = await options.authenticate(request);
      if (!principal?.id || !principal.tenantId)
        throw fail('UNAUTHORIZED', { requestId });
      const route = matchRoute(request.method, pathname);
      if (!route) throw fail('NOT_FOUND', { requestId });
      // Disabled telemetry: no span and no per-request closures.
      if (!tel.active) {
        return await authorizeAndDispatch(
          options,
          request,
          principal,
          route,
          basePath,
          url.origin,
          requestId,
          tel,
        );
      }
      // Telemetry (ADR 0037): the operation span starts only once the route is
      // known, so `authenticate` runs before it (UNAUTHORIZED stays ahead of
      // NOT_FOUND) and an unmatched path gets no span and no `http.route`.
      // The host's server span gets the route template, never the raw path.
      // Service methods called below reuse this span (D8).
      const template = routeTemplates.get(route.name);
      if (template) tel.setHttpRoute(template);
      // D13: a long poll or a stream outlives its request work, so the
      // generic operation span would cover the whole wait. `authorize` and
      // `policy` still run; only the span differs.
      if (route.name === 'list-events') {
        // The service records `filevora.events.read` and ends it before waiting.
        return await authorizeAndDispatch(
          options,
          request,
          principal,
          route,
          basePath,
          url.origin,
          requestId,
          tel,
        );
      }
      if (route.name === 'stream-events') {
        // A short setup span; it ends when the Response is returned.
        return await tel.span(
          'filevora.events.stream',
          () => ({
            'filevora.operation': route.operation,
            'filevora.route': route.name,
          }),
          () =>
            authorizeAndDispatch(
              options,
              request,
              principal,
              route,
              basePath,
              url.origin,
              requestId,
              tel,
            ),
        );
      }
      return await tel.operation(
        route.operation,
        () => ({
          'filevora.route': route.name,
          'filevora.file.id': route.fileId,
          // Dropped unless `recordTenant` is on.
          'filevora.tenant.id': principal.tenantId,
        }),
        () =>
          authorizeAndDispatch(
            options,
            request,
            principal,
            route,
            basePath,
            url.origin,
            requestId,
            tel,
          ),
      );
    } catch (error) {
      const sdk = isFileSdkError(error)
        ? error
        : fail('INVALID_CONFIG', {
            message:
              options.files.config.env === 'test' && error instanceof Error
                ? error.message
                : 'The request failed.',
            requestId,
          });
      const body = sdk.toJSON();
      body.requestId = requestId;
      if (delivery) countDelivery(tel, delivery, sdk.httpStatus);
      return json(body, sdk.httpStatus, requestId);
    }
  };
}

type Route = MatchedRoute;

/** The service's telemetry handle; the no-op for a `files` object without a resolved config. */
function handlerTelemetry(files: Files): Telemetry {
  try {
    const config = (files as { config?: unknown }).config;
    return config && typeof config === 'object'
      ? telemetryFor(files.config)
      : NOOP_TELEMETRY;
  } catch {
    return NOOP_TELEMETRY;
  }
}

/** `authorize`, then the route's work. Errors propagate to the handler's mapping. */
async function authorizeAndDispatch(
  options: FilesHandlerOptions,
  request: Request,
  principal: Principal,
  route: Route,
  basePath: string,
  origin: string,
  requestId: string,
  tel: Telemetry,
): Promise<Response> {
  const allowed = await options.authorize({
    principal,
    operation: route.operation,
    request,
  });
  if (!allowed) throw fail('FORBIDDEN', { requestId });
  return dispatch(
    options,
    request,
    principal,
    route,
    basePath,
    origin,
    requestId,
    tel,
  );
}

async function dispatch(
  options: FilesHandlerOptions,
  request: Request,
  principal: Principal,
  route: Route,
  basePath: string,
  origin: string,
  requestId: string,
  tel: Telemetry,
): Promise<Response> {
  const policy = await options.policy({ principal, request });
  const ctx = withFilesBulkAuth(
    {
      principal,
      policy,
      authorize: async (input: {
        principal: Principal;
        operation: FileOperation;
        fileId?: string;
        file?: FileRecord | null;
      }) =>
        options.authorize({
          principal: input.principal,
          operation: input.operation,
          request,
          file:
            input.file ??
            (input.fileId ? ({ id: input.fileId } as FileRecord) : null),
        }),
      ...(options.authorizeMany
        ? { authorizeMany: options.authorizeMany }
        : {}),
    },
    options,
    request,
  );
  if (route.name === 'cleanup') {
    if (options.allowRetentionCleanup !== true) {
      throw fail('FORBIDDEN', {
        message:
          'POST /retention/cleanup is disabled. Pass allowRetentionCleanup: true to createFilesHandler to enable it.',
        requestId,
      });
    }
    const body = asRecord(await readJson(request));
    return json(
      await options.files.retentionSweep({ dryRun: body.dryRun === true }, ctx),
      200,
      requestId,
    );
  }
  if (route.name === 'direct-upload') {
    const body = asRecord(await readJson(request));
    const filename = stringField(body, 'filename') ?? '';
    const mimeType = stringField(body, 'mimeType') ?? '';
    const bytes = numberField(body, 'bytes') ?? Number.NaN;
    const mode =
      body.mode === 'single' || body.mode === 'multipart'
        ? body.mode
        : undefined;
    const preset = stringField(body, 'preset');
    return json(
      await options.files.createDirectUpload(
        {
          filename,
          mimeType,
          bytes,
          ...(mode ? { mode } : {}),
          ...(preset ? { preset } : {}),
          ...(booleanField(body, 'describe') !== undefined
            ? { describe: booleanField(body, 'describe') }
            : {}),
          ...(attrsField(body) ? { attrs: attrsField(body) } : {}),
          ...parentInput(body),
        },
        ctx,
      ),
      201,
      requestId,
    );
  }
  if (route.name === 'direct-complete' && route.uploadId) {
    const body = asRecord(await readJson(request));
    const parts = Array.isArray(body.parts)
      ? body.parts.flatMap((part) => {
          if (!part || typeof part !== 'object') return [];
          const record = part as { partNumber?: unknown; etag?: unknown };
          if (
            typeof record.partNumber !== 'number' ||
            typeof record.etag !== 'string'
          ) {
            return [];
          }
          return [{ partNumber: record.partNumber, etag: record.etag }];
        })
      : undefined;
    return json(
      await options.files.completeDirectUpload(
        route.uploadId,
        {
          ...(parts ? { parts } : {}),
          ...(booleanField(body, 'describe') !== undefined
            ? { describe: booleanField(body, 'describe') }
            : {}),
        },
        ctx,
      ),
      200,
      requestId,
    );
  }
  if (route.name === 'pdf-merge') {
    const body = asRecord(await readJson(request));
    const fileIds = Array.isArray(body.fileIds)
      ? body.fileIds.filter((item): item is string => typeof item === 'string')
      : [];
    return json(
      await options.files.mergePdfs(
        fileIds,
        ctx,
        booleanField(body, 'describe'),
        optionalParentId(body),
      ),
      202,
      requestId,
    );
  }
  if (route.name === 'pdf-split' && route.fileId) {
    const body = asRecord(await readJson(request));
    const ranges = Array.isArray(body.ranges)
      ? body.ranges.map((range) =>
          Array.isArray(range)
            ? range.filter((page): page is number => typeof page === 'number')
            : [],
        )
      : [];
    return json(
      await options.files.splitPdf(
        route.fileId,
        ranges,
        ctx,
        booleanField(body, 'describe'),
        optionalParentId(body),
      ),
      202,
      requestId,
    );
  }
  if (route.name === 'describe' && route.fileId) {
    return json(
      await options.files.describeFile(route.fileId, ctx),
      202,
      requestId,
    );
  }
  if (route.name === 'transform' && route.fileId) {
    const body = await readJson(request);
    return json(
      await options.files.transform(
        route.fileId,
        body as TransformRequest,
        ctx,
      ),
      202,
      requestId,
    );
  }
  if (route.name === 'from-url') {
    const body = await readJson(request);
    const record = asRecord(body);
    const url = stringField(record, 'url') ?? '';
    const webhook = webhookFrom(record.webhook);
    const preset = stringField(record, 'preset');
    const visibility =
      record.visibility === 'public' || record.visibility === 'private'
        ? record.visibility
        : undefined;
    return json(
      await options.files.createFromUrl(
        {
          url,
          ...(webhook ? { webhook } : {}),
          ...(preset ? { preset } : {}),
          ...(visibility ? { visibility } : {}),
          ...(booleanField(record, 'describe') !== undefined
            ? { describe: booleanField(record, 'describe') }
            : {}),
          ...(attrsField(record) ? { attrs: attrsField(record) } : {}),
          ...parentInput(record),
        },
        ctx,
      ),
      202,
      requestId,
    );
  }
  if (route.name === 'create-text') {
    const record = asRecord(await readJson(request));
    const text = stringField(record, 'text') ?? '';
    const name = stringField(record, 'name');
    const visibility =
      record.visibility === 'public' || record.visibility === 'private'
        ? record.visibility
        : undefined;
    return json(
      await options.files.createTextFile(
        {
          text,
          ...(name ? { name } : {}),
          ...(visibility ? { visibility } : {}),
          ...(attrsField(record) ? { attrs: attrsField(record) } : {}),
          ...parentInput(record),
        },
        ctx,
      ),
      201,
      requestId,
    );
  }
  if (route.name === 'create-upload') {
    const body = await readJson(request);
    const record = asRecord(body);
    const filename = stringField(record, 'filename') ?? '';
    const mimeType = stringField(record, 'mimeType') ?? '';
    const bytes = numberField(record, 'bytes') ?? Number.NaN;
    if (!filename || !mimeType || Number.isNaN(bytes)) {
      throw fail('INVALID_CONFIG', {
        message: 'filename, mimeType, and bytes are required.',
        requestId,
      });
    }
    const upload = await options.files.createUpload(
      {
        filename,
        mimeType,
        bytes,
        ...(typeof record.checksum === 'string'
          ? { checksum: record.checksum }
          : {}),
        ...(typeof record.idempotencyKey === 'string'
          ? { idempotencyKey: record.idempotencyKey }
          : {}),
        ...(typeof record.preset === 'string' ? { preset: record.preset } : {}),
        ...(booleanField(record, 'describe') !== undefined
          ? { describe: booleanField(record, 'describe') }
          : {}),
        ...(record.metadata && typeof record.metadata === 'object'
          ? { metadata: record.metadata as Record<string, string> }
          : {}),
        ...(record.visibility === 'public' || record.visibility === 'private'
          ? { visibility: record.visibility }
          : {}),
        ...(webhookFrom(record.webhook)
          ? { webhook: webhookFrom(record.webhook) }
          : {}),
        ...(record.onDuplicate === 'store' ||
        record.onDuplicate === 'share' ||
        record.onDuplicate === 'return-existing'
          ? { onDuplicate: record.onDuplicate }
          : {}),
        ...parentInput(record),
      },
      ctx,
    );
    if (isDeduplicatedCreateUpload(upload)) {
      return json(upload, 200, requestId);
    }
    const prefix = `${origin}${basePath}`;
    return json(
      {
        ...upload,
        partUrlTemplate: `${prefix}/uploads/${upload.id}/parts/{partNumber}`,
        completeUrl: `${prefix}/uploads/${upload.id}/complete`,
        partUrls: await options.files.partUploadUrls(upload.id, { principal }),
      },
      201,
      requestId,
    );
  }
  if (route.name === 'get-upload' && route.uploadId) {
    return json(
      await options.files.getUpload(route.uploadId, ctx),
      200,
      requestId,
    );
  }
  if (route.name === 'write-part' && route.uploadId && route.partNumber) {
    const upload = await options.files.getUpload(route.uploadId, ctx);
    const body = await readBytes(request, upload.partSize);
    const part = await options.files.writePart(
      route.uploadId,
      route.partNumber,
      body,
      ctx,
    );
    return json(part, 200, requestId, { etag: part.etag });
  }
  if (route.name === 'complete' && route.uploadId) {
    const body = await readJson(request).catch(() => ({}));
    const record = asRecord(body);
    const file = await options.files.completeUpload(
      route.uploadId,
      {
        ...(Array.isArray(record.parts)
          ? {
              parts: record.parts as Array<{
                partNumber: number;
                etag: string;
              }>,
            }
          : {}),
        ...(typeof record.checksum === 'string'
          ? { checksum: record.checksum }
          : {}),
      },
      ctx,
    );
    return json({ file }, 200, requestId);
  }
  if (route.name === 'abort' && route.uploadId) {
    await options.files.abortUpload(route.uploadId, ctx);
    return json({ aborted: true }, 200, requestId);
  }
  if (route.name === 'list') {
    const url = new URL(request.url);
    const page = await options.files.list(
      parseListSearchParams(url.searchParams),
      ctx,
    );
    return json(page, 200, requestId);
  }
  if (route.name === 'duplicate-report') {
    const params = new URL(request.url).searchParams;
    const num = (name: string): number | undefined => {
      const value = params.get(name);
      if (value === null || value === '') return undefined;
      if (!/^\d+$/.test(value))
        throw fail('LIST_QUERY_INVALID', {
          message: `${name} must be a non-negative integer.`,
          requestId,
        });
      return Number(value);
    };
    const page = await options.files.duplicateReport(ctx, {
      ...(params.get('ownerId')?.trim()
        ? { ownerId: params.get('ownerId')!.trim() }
        : {}),
      ...(params.get('limit') ? { limit: num('limit') } : {}),
      ...(params.get('cursor')
        ? { cursor: params.get('cursor') ?? undefined }
        : {}),
    });
    return json(page, 200, requestId);
  }
  if (route.name === 'find-duplicates' && route.fileId) {
    return json(
      { files: await options.files.findDuplicates(route.fileId, ctx) },
      200,
      requestId,
    );
  }
  if (route.name === 'semanticSearch') {
    return json(
      await options.files.semanticSearch(
        asRecord(
          await readJson(request),
        ) as unknown as SemanticSearchFilesInput,
        ctx,
      ),
      200,
      requestId,
    );
  }
  if (route.name === 'batch') {
    const body = (await request.json().catch(() => ({}))) as {
      fileIds?: unknown;
    };
    const ids = Array.isArray(body.fileIds) ? (body.fileIds as string[]) : [];
    return json(
      { files: await options.files.getMany(ids, ctx) },
      200,
      requestId,
    );
  }
  if (route.name === 'trash-many') {
    const body = (await request.json().catch(() => ({}))) as {
      fileIds?: unknown;
    };
    const ids = Array.isArray(body.fileIds) ? (body.fileIds as string[]) : [];
    return json(await options.files.trashMany(ids, ctx), 200, requestId);
  }
  if (route.name === 'restore-many') {
    const body = (await request.json().catch(() => ({}))) as {
      fileIds?: unknown;
    };
    const ids = Array.isArray(body.fileIds) ? (body.fileIds as string[]) : [];
    return json(await options.files.restoreMany(ids, ctx), 200, requestId);
  }
  if (route.name === 'empty-trash') {
    const body = asRecord(await readJson(request));
    return json(
      await options.files.emptyTrash(ctx, {
        ...(typeof body.ownerId === 'string' ? { ownerId: body.ownerId } : {}),
        ...(body.dryRun === true ? { dryRun: true } : {}),
      }),
      200,
      requestId,
    );
  }
  if (route.name === 'usage') {
    const params = new URL(request.url).searchParams;
    const ownerId = params.get('ownerId')?.trim() || undefined;
    const fresh = params.get('fresh') === 'true';
    if (ownerId && ownerId !== principal.id) {
      const allowedOwner = await options.authorize({
        principal,
        operation: 'usage.read.owner',
        request,
      });
      if (!allowedOwner) throw fail('FORBIDDEN', { requestId });
    }
    return json(
      await options.files.getUsage(ctx, {
        ...(ownerId ? { ownerId } : {}),
        ...(fresh ? { fresh: true } : {}),
      }),
      200,
      requestId,
    );
  }
  if (route.name === 'list-jobs') {
    const params = new URL(request.url).searchParams;
    const stateRaw = params.get('state')?.trim();
    const type = params.get('type')?.trim() || undefined;
    const fileId = params.get('fileId')?.trim() || undefined;
    const since = params.get('since')?.trim() || undefined;
    const cursor = params.get('cursor')?.trim() || undefined;
    const limitRaw = params.get('limit');
    const limit = limitRaw ? Number(limitRaw) : undefined;
    return json(
      await options.files.listJobs(ctx, {
        ...(stateRaw
          ? {
              state: stateRaw.includes(',')
                ? (stateRaw.split(',').map((s) => s.trim()) as never)
                : (stateRaw as never),
            }
          : {}),
        ...(type ? { type } : {}),
        ...(fileId ? { fileId } : {}),
        ...(since ? { since } : {}),
        ...(cursor ? { cursor } : {}),
        ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
      }),
      200,
      requestId,
    );
  }
  if (route.name === 'retry-jobs') {
    const body = asRecord(await readJson(request).catch(() => ({})));
    return json(
      await options.files.retryJobs(
        {
          ...(typeof body.type === 'string' ? { type: body.type } : {}),
          ...(typeof body.errorCode === 'string'
            ? { errorCode: body.errorCode }
            : {}),
          ...(typeof body.since === 'string' ? { since: body.since } : {}),
          ...(typeof body.fileId === 'string' ? { fileId: body.fileId } : {}),
          ...(body.state !== undefined ? { state: body.state as never } : {}),
        },
        ctx,
        {
          ...(body.dryRun === true ? { dryRun: true } : {}),
          ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
        },
      ),
      200,
      requestId,
    );
  }
  if (route.name === 'get-job' && route.jobId) {
    return json(await options.files.getJob(route.jobId, ctx), 200, requestId);
  }
  if (route.name === 'retry-job' && route.jobId) {
    return json(await options.files.retryJob(route.jobId, ctx), 200, requestId);
  }
  if (route.name === 'cancel-job' && route.jobId) {
    return json(
      await options.files.cancelJob(route.jobId, ctx),
      200,
      requestId,
    );
  }
  if (route.name === 'list-events') {
    const params = new URL(request.url).searchParams;
    const after = params.get('after')?.trim() || undefined;
    const typesRaw = params.get('types')?.trim();
    const fileId = params.get('fileId')?.trim() || undefined;
    const limitRaw = params.get('limit');
    const waitRaw = params.get('wait');
    const limit = limitRaw ? Number(limitRaw) : undefined;
    const waitSeconds = waitRaw ? Number(waitRaw) : undefined;
    return json(
      await options.files.listEvents(ctx, {
        ...(after ? { after } : {}),
        ...(typesRaw
          ? {
              types: typesRaw
                .split(',')
                .map((t) => t.trim())
                .filter(Boolean),
            }
          : {}),
        ...(fileId ? { fileId } : {}),
        ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
        ...(waitSeconds !== undefined && Number.isFinite(waitSeconds)
          ? { waitMs: Math.max(0, waitSeconds) * 1000 }
          : {}),
      }),
      200,
      requestId,
    );
  }
  if (route.name === 'stream-events') {
    return streamEvents(options, request, ctx, requestId, tel);
  }
  if (route.name === 'reprocess' && route.fileId) {
    const body = asRecord(await readJson(request).catch(() => ({})));
    return json(
      await options.files.reprocessFile(
        route.fileId,
        {
          ...(typeof body.preset === 'string' ? { preset: body.preset } : {}),
          ...(body.onlyFailed === false ? { onlyFailed: false } : {}),
          ...(body.describe === true ? { describe: true } : {}),
          ...(body.placeholdersOnly === true ? { placeholdersOnly: true } : {}),
          ...(body.smartCropOnly === true ? { smartCropOnly: true } : {}),
        },
        ctx,
      ),
      202,
      requestId,
    );
  }
  if (route.name === 'get' && route.fileId) {
    const params = new URL(request.url).searchParams;
    const detailed = params.get('detailed') !== 'false';
    const includeTrashed = params.get('trashed') === 'include';
    return json(
      await options.files.get(route.fileId, ctx, {
        detailed,
        ...(includeTrashed ? { includeTrashed: true } : {}),
      }),
      200,
      requestId,
    );
  }
  if (route.name === 'delete' && route.fileId) {
    const permanent =
      new URL(request.url).searchParams.get('permanent') === 'true';
    const deleted = await options.files.delete(route.fileId, ctx, {
      ...(permanent ? { permanent: true } : {}),
    });
    return json(
      {
        deleted: true,
        ...(deleted.bytesFreed !== undefined
          ? { bytesFreed: deleted.bytesFreed }
          : {}),
        ...(deleted.contentStillReferenced !== undefined
          ? { contentStillReferenced: deleted.contentStillReferenced }
          : {}),
      },
      200,
      requestId,
    );
  }
  if (route.name === 'trash' && route.fileId) {
    return json(await options.files.trash(route.fileId, ctx), 200, requestId);
  }
  if (route.name === 'restore' && route.fileId) {
    return json(await options.files.restore(route.fileId, ctx), 200, requestId);
  }
  if (route.name === 'purge' && route.fileId) {
    const purged = await options.files.purge(route.fileId, ctx);
    return json(
      {
        purged: true,
        ...(purged.bytesFreed !== undefined
          ? { bytesFreed: purged.bytesFreed }
          : {}),
        ...(purged.contentStillReferenced !== undefined
          ? { contentStillReferenced: purged.contentStillReferenced }
          : {}),
      },
      200,
      requestId,
    );
  }
  if (route.name === 'progress' && route.fileId) {
    const wantsJson = (request.headers.get('accept') ?? '').includes(
      'application/json',
    );
    if (wantsJson) {
      return json(
        await options.files.processingSnapshot(route.fileId, ctx, {
          baseUrl: `${origin}${basePath}`,
        }),
        200,
        requestId,
      );
    }
    const fileId = route.fileId;
    const encoder = new TextEncoder();
    const stop = new AbortController();
    let closed = false;
    const stream = new ReadableStream({
      // `start` runs inside the operation's context, but the operation span
      // ends when the Response is returned: the polling loop runs with
      // Filevora spans suppressed (D13).
      start: (controller) =>
        tel.suppressed(async () => {
          try {
            for await (const snapshot of options.files.watchProgress(
              fileId,
              ctx,
              { baseUrl: `${origin}${basePath}`, signal: stop.signal },
            )) {
              controller.enqueue(
                encoder.encode(`data: ${JSON.stringify(snapshot)}\n\n`),
              );
            }
          } catch (error) {
            const message =
              error instanceof Error ? error.message : 'progress failed';
            controller.enqueue(
              encoder.encode(
                `event: error\ndata: ${JSON.stringify({ message })}\n\n`,
              ),
            );
          } finally {
            if (!closed) controller.close();
          }
        }),
      cancel() {
        closed = true;
        stop.abort();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        'x-request-id': requestId,
      },
    });
  }
  if (route.name === 'versions' && route.fileId) {
    return json(
      await options.files.getDeliveryUrls(
        route.fileId,
        { baseUrl: `${origin}${basePath}` },
        ctx,
      ),
      200,
      requestId,
    );
  }
  if (
    (route.name === 'patch-attrs' || route.name === 'replace-attrs') &&
    route.fileId
  ) {
    const record = asRecord(await readJson(request));
    return json(
      await options.files.patchAttrs(
        route.fileId,
        attrsField(record) ?? {},
        ctx,
        route.name === 'replace-attrs' ? 'replace' : 'merge',
      ),
      200,
      requestId,
    );
  }
  if (
    (route.name === 'replace-tags' ||
      route.name === 'add-tags' ||
      route.name === 'remove-tags') &&
    route.fileId
  ) {
    const record = asRecord(await readJson(request));
    const tags = tagList(record.tags);
    const file =
      route.name === 'add-tags'
        ? await options.files.addTags(route.fileId, tags, ctx)
        : route.name === 'remove-tags'
          ? await options.files.removeTags(route.fileId, tags, ctx)
          : await options.files.replaceTags(route.fileId, tags, ctx);
    return json(file, 200, requestId);
  }
  if (route.name === 'favorite' && route.fileId) {
    const record = asRecord(await readJson(request));
    return json(
      await options.files.setFavorite(
        route.fileId,
        record.favorite === true,
        ctx,
      ),
      200,
      requestId,
    );
  }
  if (route.name === 'library-hidden' && route.fileId) {
    const record = asRecord(await readJson(request));
    return json(
      await options.files.setLibraryHidden(
        route.fileId,
        record.hidden === true,
        ctx,
      ),
      200,
      requestId,
    );
  }
  if (route.name === 'proxy' && route.fileId) {
    const record = asRecord(await readJson(request).catch(() => ({})));
    const version = stringField(record, 'version');
    const expiresIn = numberField(record, 'expiresIn');
    return json(
      await options.files.signProxyUrl(
        route.fileId,
        {
          ...(version ? { version } : {}),
          ...(expiresIn ? { expiresIn } : {}),
          baseUrl: `${origin}${basePath}`,
        },
        ctx,
      ),
      200,
      requestId,
    );
  }
  if (route.name === 'download-ticket' && route.fileId) {
    const record = asRecord(await readJson(request).catch(() => ({})));
    const version = stringField(record, 'version');
    const filename = stringField(record, 'filename');
    const expiresIn = numberField(record, 'expiresIn');
    return json(
      await options.files.mintDownloadTicket(
        route.fileId,
        {
          ...(version ? { version } : {}),
          ...(filename ? { filename } : {}),
          ...(expiresIn ? { expiresIn } : {}),
          baseUrl: `${origin}${basePath}`,
        },
        ctx,
      ),
      200,
      requestId,
    );
  }
  if (route.name === 'visibility' && route.fileId) {
    const body = await readJson(request);
    const record = asRecord(body);
    return json(
      await options.files.setVisibility(
        route.fileId,
        record.visibility as Visibility,
        ctx,
      ),
      200,
      requestId,
    );
  }
  if (route.name === 'revoke-urls' && route.fileId) {
    return json(
      await options.files.revokeUrls(route.fileId, ctx),
      200,
      requestId,
    );
  }
  if (route.name === 'delivery' && route.fileId) {
    const body = await readJson(request).catch(() => ({}));
    const record = asRecord(body);
    const expires =
      typeof record.expiresInSeconds === 'number'
        ? record.expiresInSeconds
        : undefined;
    const delivery = await options.files.getDeliveryUrls(
      route.fileId,
      {
        baseUrl: `${origin}${basePath}`,
        ...(expires ? { expiresInSeconds: expires } : {}),
      },
      ctx,
    );
    return json(delivery, 200, requestId);
  }
  const bulkOperation = bulkRouteOperation(route.name);
  if (bulkOperation) {
    const record = asRecord(await readJson(request));
    const input = parseBulkInput(record, bulkOperation, requestId);
    const result = await options.files.bulk(input, ctx);
    return json(result, bulkHttpStatus(result), requestId);
  }
  if (route.name === 'get-bulk' && route.bulkId) {
    return json(await options.files.getBulk(route.bulkId, ctx), 200, requestId);
  }
  if (route.name === 'create-archive') {
    const record = asRecord(await readJson(request));
    const grant = await options.files.createArchive(
      {
        ...parseArchiveInput(record),
        baseUrl: `${origin}${basePath}`,
      },
      ctx,
    );
    return json(grant, 201, requestId);
  }
  if (route.name === 'get-archive' && route.archiveId) {
    return json(
      await options.files.getArchive(route.archiveId, ctx),
      200,
      requestId,
    );
  }
  if (route.name === 'cancel-archive' && route.archiveId) {
    return json(
      await options.files.cancelArchive(route.archiveId, ctx),
      200,
      requestId,
    );
  }
  if (route.name === 'create-folder') {
    const body = asRecord(await readJson(request));
    return json(
      await options.files.createFolder(
        {
          name: stringField(body, 'name') ?? '',
          ...parentInput(body),
        },
        ctx,
      ),
      201,
      requestId,
    );
  }
  if (route.name === 'list-folders') {
    return json(
      await options.files.listFolders(
        folderListQuery(new URL(request.url).searchParams),
        ctx,
      ),
      200,
      requestId,
    );
  }
  if (route.name === 'folder-contents') {
    return json(
      await options.files.listFolderContents(
        folderContentsQuery(new URL(request.url).searchParams),
        ctx,
      ),
      200,
      requestId,
    );
  }
  if (route.name === 'rename-folder' && route.folderId) {
    const body = asRecord(await readJson(request));
    return json(
      await options.files.renameFolder(
        route.folderId,
        { name: stringField(body, 'name') ?? '' },
        ctx,
      ),
      200,
      requestId,
    );
  }
  if (route.name === 'move-folder' && route.folderId) {
    const body = asRecord(await readJson(request));
    return json(
      await options.files.moveFolder(
        route.folderId,
        { parentId: moveParentBody(body) },
        ctx,
      ),
      200,
      requestId,
    );
  }
  if (route.name === 'delete-folder' && route.folderId) {
    return json(
      await options.files.deleteFolder(route.folderId, ctx),
      200,
      requestId,
    );
  }
  if (route.name === 'trash-folder' && route.folderId) {
    return json(
      await options.files.trashFolder(route.folderId, ctx),
      200,
      requestId,
    );
  }
  if (route.name === 'restore-folder' && route.folderId) {
    return json(
      await options.files.restoreFolder(route.folderId, ctx),
      200,
      requestId,
    );
  }
  if (route.name === 'move-file' && route.fileId) {
    const body = asRecord(await readJson(request));
    return json(
      await options.files.moveFile(
        route.fileId,
        { parentId: moveParentBody(body) },
        ctx,
      ),
      200,
      requestId,
    );
  }
  if (route.name === 'set-focus' && route.fileId) {
    const raw = await readJson(request);
    const point =
      raw === null
        ? null
        : (() => {
            const body = asRecord(raw);
            if (typeof body.x !== 'number' || typeof body.y !== 'number') {
              throw fail('FOCUS_INVALID');
            }
            return { x: body.x, y: body.y };
          })();
    return json(
      await options.files.setFocus(route.fileId, point, ctx),
      200,
      requestId,
    );
  }
  if (route.name === 'rename-file' && route.fileId) {
    const body = asRecord(await readJson(request));
    return json(
      await options.files.renameFile(
        route.fileId,
        { name: stringField(body, 'name') ?? '' },
        ctx,
      ),
      200,
      requestId,
    );
  }
  throw fail('NOT_FOUND', { requestId });
}

function bulkHttpStatus(result: BulkResult | BulkJobRef): number {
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

function parseBulkInput(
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

function parseArchiveInput(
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

async function sendArchive(
  files: Files,
  token: string,
  request: Request,
  requestId: string,
): Promise<Response> {
  const opened = await files.openArchiveStream(token, {
    signal: request.signal,
  });
  const filename = safeDownloadName(opened.filename);
  const encoded = encodeURIComponent(filename);
  const headers = new Headers({
    'content-type': 'application/zip',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'content-disposition': `attachment; filename*=UTF-8''${encoded}`,
    'content-length': String(opened.contentLength),
    'x-request-id': requestId,
  });
  const body = Readable.toWeb(opened.stream) as ReadableStream;
  return new Response(body, { status: 200, headers });
}

async function sendContent(
  files: Files,
  token: string,
  request: Request,
  requestId: string,
): Promise<Response> {
  const rangeHeader = request.headers.get('range');
  const range = rangeHeader ? parseRange(rangeHeader) : undefined;
  const opened = await files.openOriginal(
    decodeURIComponent(token),
    range,
    clientIp(request),
  );
  const headers = new Headers({
    'content-type': opened.contentType,
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, no-store',
    'content-disposition': `${opened.disposition ?? 'attachment'}; filename="${opened.fileName.replace(/"/g, '')}"`,
    'accept-ranges': 'bytes',
    'x-request-id': requestId,
  });
  if (range) {
    headers.set(
      'content-range',
      `bytes ${opened.start}-${opened.end}/${opened.total}`,
    );
    headers.set('content-length', String(opened.end - opened.start + 1));
    const bytes =
      opened.body instanceof Uint8Array ? opened.body : new Uint8Array();
    return new Response(bytes, { status: 206, headers });
  }
  headers.set('content-length', String(opened.total));
  const stream =
    opened.body instanceof Uint8Array
      ? new Response(opened.body).body
      : opened.body;
  return new Response(stream, { status: 200, headers });
}

/**
 * `/content/hls/{token}/{subPath}`. The sub-path is matched raw (never
 * percent-decoded) against the package allowlist by the service, so `%2F`,
 * `%2e%2e`, `//`, or any other encoding never reaches storage.
 */
const HLS_PRIVATE_RE = /^\/content\/hls\/([A-Za-z0-9_\-.]{20,1024})\/(.+)$/;
/** `/public/{fileId}/hls/{subPath}`. The bare `/public/{fileId}/hls` stays on the `/public/:fileId/:version` route. */
const HLS_PUBLIC_RE = /^\/public\/([^/]+)\/hls\/(.*)$/;

function isHlsPackageSignal(error: unknown): boolean {
  return (
    isFileSdkError(error) &&
    error.code === 'DELIVERY_NOT_FOUND' &&
    error.context?.hlsPackage === true
  );
}

function hlsNotFound() {
  return fail('DELIVERY_NOT_FOUND', {
    message: 'The path is not part of an HLS package.',
  });
}

/** Range applies to segments and init files; playlists are always sent whole. */
function hlsRange(
  request: Request,
  subPath: string,
): { start: number; end?: number } | undefined {
  const header = request.headers.get('range');
  if (!header || subPath.endsWith('.m3u8')) return undefined;
  return parseRange(header);
}

/** `.m3u8` paths are playlists; everything else (segments, init files) is `hls_segment`. */
function hlsKind(subPath: string): TelemetryDeliveryKind {
  return subPath.endsWith('.m3u8') ? 'hls_playlist' : 'hls_segment';
}

/**
 * `filevora.delivery.count` and `filevora.delivery.bytes` for a served
 * delivery response (D17/D18), recorded here once per HTTP request (direct
 * SDK `open*` calls are not requests and do not count). Suppressed HLS
 * segments count too: suppression only stops spans. The final kind comes
 * from the response: an inline `/content` response is `proxy`, the
 * `/public/{id}/hls` 302 is `redirect`. Bytes are the `Content-Length` of a
 * 200/206 body (not HEAD); a 302 to storage counts none.
 */
function delivered(
  tel: Telemetry,
  kind: TelemetryDeliveryKind,
  request: Request,
  response: Response,
): Response {
  if (!tel.metering) return response;
  try {
    let final = kind;
    if (
      kind === 'content' &&
      response.headers.get('content-disposition')?.startsWith('inline')
    ) {
      final = 'proxy';
    } else if (kind === 'public' && response.status === 302) {
      final = 'redirect';
    }
    countDelivery(tel, final, response.status);
    if (
      (response.status === 200 || response.status === 206) &&
      request.method !== 'HEAD'
    ) {
      const length = Number(response.headers.get('content-length'));
      if (Number.isSafeInteger(length) && length > 0) {
        tel.count('filevora.delivery.bytes', length, {
          'filevora.delivery.kind': final,
        });
      }
    }
  } catch {
    // Telemetry never changes the response.
  }
  return response;
}

function countDelivery(
  tel: Telemetry,
  kind: TelemetryDeliveryKind,
  status: number,
): void {
  if (!tel.metering) return;
  tel.count('filevora.delivery.count', 1, {
    'filevora.delivery.kind': kind,
    'filevora.status_class': statusClass(status),
  });
}

/**
 * One `filevora.delivery.serve` span for a token/public route (D8), reused by
 * the service method the sender calls. The span ends when the `Response` is
 * returned (time to response headers); a streamed body continues afterwards.
 * HLS segment/init requests do not come here unless `segmentSpans` (D14): the
 * routes run them suppressed, which also keeps child spans (storage) quiet.
 */
function served(
  tel: Telemetry,
  route: string,
  kind: TelemetryDeliveryKind,
  fileId: string | null,
  run: (span: TelemetrySpan) => Promise<Response>,
): Promise<Response> {
  return tel.serveSpan(
    kind,
    () => ({ 'filevora.route': route, 'filevora.file.id': fileId }),
    run,
  );
}

async function sendHlsPrivate(
  files: Files,
  token: string,
  subPath: string,
  request: Request,
  requestId: string,
): Promise<Response> {
  return sendHls(
    await files.openHlsPrivate(token, subPath, hlsRange(request, subPath)),
    request,
    requestId,
  );
}

async function sendHlsPublic(
  files: Files,
  fileId: string,
  subPath: string,
  request: Request,
  requestId: string,
): Promise<Response> {
  return sendHls(
    await files.openHlsPublic(fileId, subPath, hlsRange(request, subPath)),
    request,
    requestId,
  );
}

/** No content-disposition: players fetch these objects inline. */
function sendHls(
  result: HlsDeliveryResult,
  request: Request,
  requestId: string,
): Response {
  const headers = new Headers({
    'cache-control': result.cacheControl,
    'x-content-type-options': 'nosniff',
    'x-request-id': requestId,
  });
  if (result.kind === 'redirect') {
    headers.set('location', result.location);
    return new Response(null, { status: 302, headers });
  }
  headers.set('content-type', result.contentType);
  headers.set('content-length', String(result.contentLength));
  if (result.contentRange) headers.set('content-range', result.contentRange);
  if (result.acceptRanges) headers.set('accept-ranges', result.acceptRanges);
  if (request.method === 'HEAD') {
    if (!(result.body instanceof Uint8Array)) {
      void result.body.cancel().catch(() => undefined);
    }
    return new Response(null, { status: result.status, headers });
  }
  const body =
    result.body instanceof Uint8Array
      ? new Response(result.body).body
      : result.body;
  return new Response(body, { status: result.status, headers });
}

function clientIp(request: Request): string | undefined {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0]?.trim() || undefined;
  return request.headers.get('x-real-ip') ?? undefined;
}

/** `/public/:fileId/:version`, or the 302 to the master playlist of an HLS package. */
async function sendPublicOrHls(
  files: Files,
  fileId: string,
  version: string,
  request: Request,
  requestId: string,
  span: TelemetrySpan,
): Promise<Response> {
  try {
    return await sendPublic(files, fileId, version, request, requestId);
  } catch (error) {
    // `/public/{fileId}/hls` of an HLS package: the master playlist,
    // relative to this path. A pre-1.4 custom version named `hls` is
    // served above exactly as before.
    if (version !== 'hls' || !isHlsPackageSignal(error)) throw error;
    if (span.recording) span.set({ 'filevora.delivery.kind': 'redirect' });
    return new Response(null, {
      status: 302,
      headers: {
        location: 'hls/master.m3u8',
        'cache-control': 'public, max-age=60',
        'x-content-type-options': 'nosniff',
        'x-request-id': requestId,
      },
    });
  }
}

async function sendPublic(
  files: Files,
  assetId: string,
  version: string,
  request: Request,
  requestId: string,
): Promise<Response> {
  const rangeHeader = request.headers.get('range');
  const range = rangeHeader ? parseRange(rangeHeader) : undefined;
  const opened = await files.openPublic(assetId, version, range);
  const headers = new Headers({
    'content-type': opened.contentType,
    'x-content-type-options': 'nosniff',
    'cache-control': 'public, max-age=60',
    'content-disposition': `inline; filename="${opened.fileName.replace(/"/g, '')}"`,
    'accept-ranges': 'bytes',
    'x-request-id': requestId,
  });
  if (range) {
    headers.set(
      'content-range',
      `bytes ${opened.start}-${opened.end}/${opened.total}`,
    );
    headers.set('content-length', String(opened.end - opened.start + 1));
    const bytes =
      opened.body instanceof Uint8Array ? opened.body : new Uint8Array();
    return new Response(bytes, { status: 206, headers });
  }
  headers.set('content-length', String(opened.total));
  const stream =
    opened.body instanceof Uint8Array
      ? new Response(opened.body).body
      : opened.body;
  return new Response(stream, { status: 200, headers });
}

function parseRange(header: string): { start: number; end?: number } {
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

function stripBase(pathname: string, basePath: string): string {
  if (!basePath) return pathname;
  if (pathname === basePath) return '/';
  if (pathname.startsWith(`${basePath}/`))
    return pathname.slice(basePath.length);
  return pathname;
}

async function readBytes(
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

async function readJson(request: Request): Promise<unknown> {
  const bytes = await readBytes(request, 1_000_000);
  if (bytes.byteLength === 0) return {};
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw fail('INVALID_CONFIG', { message: 'The request body is not JSON.' });
  }
}

function webhookFrom(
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

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function booleanField(
  record: Record<string, unknown>,
  key: string,
): boolean | undefined {
  if (record[key] === true || record[key] === false) return record[key];
  return undefined;
}

function stringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  return typeof record[key] === 'string' ? record[key] : undefined;
}

/** Omitted stays undefined. Null is the root. Any other set value is rejected later. */
function optionalParentId(
  record: Record<string, unknown>,
): string | null | undefined {
  if (!Object.hasOwn(record, 'parentId')) return undefined;
  const value = record.parentId;
  if (value === null || typeof value === 'string') return value;
  return '';
}

/** Spread onto a create body. `tenantId` and `ownerId` on the body are ignored. */
function parentInput(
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
function moveParentBody(record: Record<string, unknown>): string | null {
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
function folderListQuery(params: URLSearchParams): {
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
function folderContentsQuery(params: URLSearchParams): {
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

function attrsField(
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

function tagList(value: unknown): Array<{ tag: string; category?: string }> {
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

function numberField(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  return typeof record[key] === 'number' ? record[key] : undefined;
}

function json(
  body: unknown,
  status: number,
  requestId: string,
  extra?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-request-id': requestId,
      ...extra,
    },
  });
}

/** SSE id for an event: the `after` cursor that resumes right after it. */
function sseEventId(event: { createdAt: string; id: string }): string {
  return Buffer.from(
    JSON.stringify({ createdAt: event.createdAt, id: event.id }),
    'utf8',
  ).toString('base64url');
}

const SSE_HEARTBEAT_MS = 15_000;

/**
 * `GET /events/stream`: the tenant event log as Server-Sent Events. Each
 * message carries `id: <cursor>`, so a reconnecting EventSource resumes from
 * `Last-Event-ID` without gaps (the header wins over `?after=`). The cursor is
 * validated before the stream opens, so an expired one still answers 410.
 */
async function streamEvents(
  options: FilesHandlerOptions,
  request: Request,
  ctx: { principal: Principal },
  requestId: string,
  tel: Telemetry,
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const after =
    request.headers.get('last-event-id')?.trim() ||
    params.get('after')?.trim() ||
    undefined;
  const typesRaw = params.get('types')?.trim();
  const types = typesRaw
    ? typesRaw
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
    : undefined;
  const fileId = params.get('fileId')?.trim() || undefined;
  const filter = {
    ...(after ? { after } : {}),
    ...(types && types.length > 0 ? { types } : {}),
    ...(fileId ? { fileId } : {}),
  };
  // Throws EVENTS_CURSOR_EXPIRED (410) / LIST_QUERY_INVALID before streaming.
  // Part of the `filevora.events.stream` setup span: no separate read span.
  await tel.suppressed(() =>
    options.files.listEvents(ctx, { ...filter, limit: 1 }),
  );
  const encoder = new TextEncoder();
  const stop = new AbortController();
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    // The polling loop outlives the setup span: no Filevora spans (D13).
    start: (controller) =>
      tel.suppressed(async () => {
        const send = (chunk: string) => {
          if (!closed) controller.enqueue(encoder.encode(chunk));
        };
        send(': connected\n\n');
        heartbeat = setInterval(
          () => send(': keepalive\n\n'),
          SSE_HEARTBEAT_MS,
        );
        heartbeat.unref?.();
        try {
          for await (const event of options.files.watchEvents(ctx, {
            ...filter,
            intervalMs: 1_000,
            signal: stop.signal,
          })) {
            send(
              `id: ${sseEventId(event)}\ndata: ${JSON.stringify(event)}\n\n`,
            );
          }
        } catch (error) {
          if (!stop.signal.aborted) {
            const message =
              error instanceof Error ? error.message : 'event stream failed';
            send(
              `event: error\ndata: ${JSON.stringify({
                ...(isFileSdkError(error) ? { code: error.code } : {}),
                message,
              })}\n\n`,
            );
          }
        } finally {
          if (heartbeat) clearInterval(heartbeat);
          if (!closed) {
            closed = true;
            controller.close();
          }
        }
      }),
    cancel() {
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      stop.abort();
    },
  });
  request.signal?.addEventListener('abort', () => stop.abort(), { once: true });
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      'x-request-id': requestId,
    },
  });
}
