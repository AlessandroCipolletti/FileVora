import type { FilesHandlerOptions } from './handler-options.js';
import { createRequestId, fail, isFileSdkError } from '../errors/error.js';
import { HTTP_ROUTES, type MatchedRoute, matchRoute } from './route-table.js';
import {
  NOOP_SPAN,
  NOOP_TELEMETRY,
  type Telemetry,
  type TelemetryDeliveryKind,
  telemetryFor,
} from '../telemetry/index.js';
import { stripBase } from './read-request.js';
import {
  countDelivery,
  delivered,
  HLS_PRIVATE_RE,
  HLS_PUBLIC_RE,
  hlsKind,
  hlsNotFound,
  json,
  sendArchive,
  sendContent,
  sendHlsPrivate,
  sendHlsPublic,
  sendPublicOrHls,
  served,
} from './send-content.js';
import type { Files } from '../server/index.js';
import type { Principal } from '../types/index.js';
import { dispatch } from './routes/dispatch.js';

export { handleNodeRequest } from './node.js';
export type { FilesHandlerOptions } from './handler-options.js';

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
