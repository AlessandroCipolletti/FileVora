import type { DispatchContext } from '../dispatch-context.js';
import { fail } from '../../errors/error.js';
import {
  asRecord,
  folderContentsQuery,
  folderListQuery,
  moveParentBody,
  parentInput,
  readJson,
  stringField,
} from '../read-request.js';
import { json } from '../send-content.js';

async function handleCreateFolder(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'create-folder')) throw fail('NOT_FOUND', { requestId });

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

async function handleListFolders(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'list-folders')) throw fail('NOT_FOUND', { requestId });

  return json(
    await options.files.listFolders(
      folderListQuery(new URL(request.url).searchParams),
      ctx,
    ),
    200,
    requestId,
  );
}

async function handleFolderContents(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'folder-contents'))
    throw fail('NOT_FOUND', { requestId });

  return json(
    await options.files.listFolderContents(
      folderContentsQuery(new URL(request.url).searchParams),
      ctx,
    ),
    200,
    requestId,
  );
}

async function handleRenameFolder(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'rename-folder' && route.folderId))
    throw fail('NOT_FOUND', { requestId });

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

async function handleMoveFolder(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'move-folder' && route.folderId))
    throw fail('NOT_FOUND', { requestId });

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

async function handleDeleteFolder(http: DispatchContext): Promise<Response> {
  const { options, route, requestId, ctx } = http;
  if (!(route.name === 'delete-folder' && route.folderId))
    throw fail('NOT_FOUND', { requestId });

  return json(
    await options.files.deleteFolder(route.folderId, ctx),
    200,
    requestId,
  );
}

async function handleTrashFolder(http: DispatchContext): Promise<Response> {
  const { options, route, requestId, ctx } = http;
  if (!(route.name === 'trash-folder' && route.folderId))
    throw fail('NOT_FOUND', { requestId });

  return json(
    await options.files.trashFolder(route.folderId, ctx),
    200,
    requestId,
  );
}

async function handleRestoreFolder(http: DispatchContext): Promise<Response> {
  const { options, route, requestId, ctx } = http;
  if (!(route.name === 'restore-folder' && route.folderId))
    throw fail('NOT_FOUND', { requestId });

  return json(
    await options.files.restoreFolder(route.folderId, ctx),
    200,
    requestId,
  );
}

export const foldersRouteHandlers: Record<
  string,
  (http: DispatchContext) => Promise<Response>
> = {
  'create-folder': handleCreateFolder,
  'list-folders': handleListFolders,
  'folder-contents': handleFolderContents,
  'rename-folder': handleRenameFolder,
  'move-folder': handleMoveFolder,
  'delete-folder': handleDeleteFolder,
  'trash-folder': handleTrashFolder,
  'restore-folder': handleRestoreFolder,
};
