import type { DispatchContext } from '../dispatch-context.js';
import { fail } from '../../errors/error.js';
import { parseListSearchParams } from '../../server/list-query.js';
import { json } from '../send-content.js';
import {
  asRecord,
  attrsField,
  moveParentBody,
  numberField,
  readJson,
  stringField,
  tagList,
} from '../read-request.js';
import type {
  SemanticSearchFilesInput,
  Visibility,
} from '../../types/index.js';

async function handleList(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'list')) throw fail('NOT_FOUND', { requestId });

  const url = new URL(request.url);
  const page = await options.files.list(
    parseListSearchParams(url.searchParams),
    ctx,
  );
  return json(page, 200, requestId);
}

async function handleDuplicateReport(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'duplicate-report'))
    throw fail('NOT_FOUND', { requestId });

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

async function handleFindDuplicates(http: DispatchContext): Promise<Response> {
  const { options, route, requestId, ctx } = http;
  if (!(route.name === 'find-duplicates' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

  return json(
    { files: await options.files.findDuplicates(route.fileId, ctx) },
    200,
    requestId,
  );
}

async function handleSemanticSearch(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'semanticSearch'))
    throw fail('NOT_FOUND', { requestId });

  return json(
    await options.files.semanticSearch(
      asRecord(await readJson(request)) as unknown as SemanticSearchFilesInput,
      ctx,
    ),
    200,
    requestId,
  );
}

async function handleBatch(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'batch')) throw fail('NOT_FOUND', { requestId });

  const body = (await request.json().catch(() => ({}))) as {
    fileIds?: unknown;
  };
  const ids = Array.isArray(body.fileIds) ? (body.fileIds as string[]) : [];
  return json({ files: await options.files.getMany(ids, ctx) }, 200, requestId);
}

async function handleTrashMany(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'trash-many')) throw fail('NOT_FOUND', { requestId });

  const body = (await request.json().catch(() => ({}))) as {
    fileIds?: unknown;
  };
  const ids = Array.isArray(body.fileIds) ? (body.fileIds as string[]) : [];
  return json(await options.files.trashMany(ids, ctx), 200, requestId);
}

async function handleRestoreMany(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'restore-many')) throw fail('NOT_FOUND', { requestId });

  const body = (await request.json().catch(() => ({}))) as {
    fileIds?: unknown;
  };
  const ids = Array.isArray(body.fileIds) ? (body.fileIds as string[]) : [];
  return json(await options.files.restoreMany(ids, ctx), 200, requestId);
}

async function handleEmptyTrash(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'empty-trash')) throw fail('NOT_FOUND', { requestId });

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

async function handleUsage(http: DispatchContext): Promise<Response> {
  const { options, request, principal, route, requestId, ctx } = http;
  if (!(route.name === 'usage')) throw fail('NOT_FOUND', { requestId });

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

async function handleGet(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'get' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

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

async function handleDelete(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'delete' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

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

async function handleTrash(http: DispatchContext): Promise<Response> {
  const { options, route, requestId, ctx } = http;
  if (!(route.name === 'trash' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

  return json(await options.files.trash(route.fileId, ctx), 200, requestId);
}

async function handleRestore(http: DispatchContext): Promise<Response> {
  const { options, route, requestId, ctx } = http;
  if (!(route.name === 'restore' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

  return json(await options.files.restore(route.fileId, ctx), 200, requestId);
}

async function handlePurge(http: DispatchContext): Promise<Response> {
  const { options, route, requestId, ctx } = http;
  if (!(route.name === 'purge' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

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

async function handleProgress(http: DispatchContext): Promise<Response> {
  const { options, request, route, basePath, origin, requestId, tel, ctx } =
    http;
  if (!(route.name === 'progress' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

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

async function handleVersions(http: DispatchContext): Promise<Response> {
  const { options, route, basePath, origin, requestId, ctx } = http;
  if (!(route.name === 'versions' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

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

async function handlePatchAttrsGroup(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(
    (route.name === 'patch-attrs' || route.name === 'replace-attrs') &&
    route.fileId
  ))
    throw fail('NOT_FOUND', { requestId });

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

async function handleReplaceTagsGroup(
  http: DispatchContext,
): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(
    (route.name === 'replace-tags' ||
      route.name === 'add-tags' ||
      route.name === 'remove-tags') &&
    route.fileId
  ))
    throw fail('NOT_FOUND', { requestId });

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

async function handleFavorite(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'favorite' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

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

async function handleLibraryHidden(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'library-hidden' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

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

async function handleProxy(http: DispatchContext): Promise<Response> {
  const { options, request, route, basePath, origin, requestId, ctx } = http;
  if (!(route.name === 'proxy' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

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

async function handleDownloadTicket(http: DispatchContext): Promise<Response> {
  const { options, request, route, basePath, origin, requestId, ctx } = http;
  if (!(route.name === 'download-ticket' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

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

async function handleVisibility(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'visibility' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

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

async function handleRevokeUrls(http: DispatchContext): Promise<Response> {
  const { options, route, requestId, ctx } = http;
  if (!(route.name === 'revoke-urls' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

  return json(
    await options.files.revokeUrls(route.fileId, ctx),
    200,
    requestId,
  );
}

async function handleDelivery(http: DispatchContext): Promise<Response> {
  const { options, request, route, basePath, origin, requestId, ctx } = http;
  if (!(route.name === 'delivery' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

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

async function handleMoveFile(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'move-file' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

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

async function handleSetFocus(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'set-focus' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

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

async function handleRenameFile(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'rename-file' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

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

export const filesRouteHandlers: Record<
  string,
  (http: DispatchContext) => Promise<Response>
> = {
  list: handleList,
  'duplicate-report': handleDuplicateReport,
  'find-duplicates': handleFindDuplicates,
  semanticSearch: handleSemanticSearch,
  batch: handleBatch,
  'trash-many': handleTrashMany,
  'restore-many': handleRestoreMany,
  'empty-trash': handleEmptyTrash,
  usage: handleUsage,
  get: handleGet,
  delete: handleDelete,
  trash: handleTrash,
  restore: handleRestore,
  purge: handlePurge,
  progress: handleProgress,
  versions: handleVersions,
  'patch-attrs': handlePatchAttrsGroup,
  'replace-attrs': handlePatchAttrsGroup,
  'replace-tags': handleReplaceTagsGroup,
  'add-tags': handleReplaceTagsGroup,
  'remove-tags': handleReplaceTagsGroup,
  favorite: handleFavorite,
  'library-hidden': handleLibraryHidden,
  proxy: handleProxy,
  'download-ticket': handleDownloadTicket,
  visibility: handleVisibility,
  'revoke-urls': handleRevokeUrls,
  delivery: handleDelivery,
  'move-file': handleMoveFile,
  'set-focus': handleSetFocus,
  'rename-file': handleRenameFile,
};
