import type {
  DedupMode,
  DeleteFolderResult,
  FileRecord,
  FolderContents,
  FolderRecord,
  Page,
  Visibility,
} from '../types/index.js';
import type { ListFolderContentsInput } from './folder-contents.js';
import type { ListFoldersInput } from './folders.js';
import type { RequestContext } from './request-context.js';

export interface HostMetadata {
  patchAttrs(
    assetId: string,
    attrs: Record<string, string>,
    ctx: RequestContext,
    mode?: 'merge' | 'replace',
  ): Promise<FileRecord>;
  storeAttrs(
    assetId: string,
    attrs: Record<string, string>,
    ctx: RequestContext,
    mode: 'merge' | 'replace',
  ): Promise<FileRecord>;
  replaceTags(
    assetId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  tagsOperation(
    assetId: string,
    ctx: RequestContext,
    fn: () => Promise<FileRecord>,
  ): Promise<FileRecord>;
  storeReplacedTags(
    assetId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  addTags(
    assetId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  storeAddedTags(
    assetId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  removeTags(
    assetId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  storeRemovedTags(
    assetId: string,
    tags: Array<{ tag: string; category?: string }>,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  setFavorite(
    assetId: string,
    favorite: boolean,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  storeFavorite(
    assetId: string,
    favorite: boolean,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  setLibraryHidden(
    assetId: string,
    hidden: boolean,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  storeLibraryHidden(
    assetId: string,
    hidden: boolean,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  createTextFile(
    input: {
      text: string;
      name?: string;
      visibility?: Visibility;
      metadata?: Record<string, string>;
      attrs?: Record<string, string>;
      onDuplicate?: DedupMode;
      parentId?: string | null;
    },
    ctx: RequestContext,
  ): Promise<FileRecord>;
  storeTextFile(
    input: {
      text: string;
      name?: string;
      visibility?: Visibility;
      metadata?: Record<string, string>;
      attrs?: Record<string, string>;
      onDuplicate?: DedupMode;
      parentId?: string | null;
    },
    ctx: RequestContext,
  ): Promise<FileRecord>;
  setVisibility(
    assetId: string,
    visibility: Visibility,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  storeVisibility(
    assetId: string,
    visibility: Visibility,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  describeFile(fileId: string, ctx: RequestContext): Promise<FileRecord>;
  hasReadyOptimized(fileId: string): Promise<boolean>;
  markDescribe(fileId: string): Promise<void>;
  finishDescribe(
    fileId: string,
    opts?: { retrigger?: boolean; requestedBy?: string },
  ): Promise<void>;
  setFocus(
    fileId: string,
    point: { x: number; y: number } | null,
    ctx: RequestContext,
  ): Promise<FileRecord>;
  renameFile(
    fileId: string,
    input: { name: string },
    ctx: RequestContext,
  ): Promise<FileRecord>;
  moveFile(
    fileId: string,
    input: { parentId: string | null },
    ctx: RequestContext,
  ): Promise<FileRecord>;
  moveFileParent(
    fileId: string,
    input: { parentId: string | null },
    ctx: RequestContext,
  ): Promise<FileRecord>;
  createFolder(
    input: { name: string; parentId?: string | null },
    ctx: RequestContext,
  ): Promise<FolderRecord>;
  listFolders(
    input: ListFoldersInput,
    ctx: RequestContext,
  ): Promise<Page<FolderRecord>>;
  listFolderContents(
    input: ListFolderContentsInput,
    ctx: RequestContext,
  ): Promise<FolderContents>;
  renameFolder(
    id: string,
    input: { name: string },
    ctx: RequestContext,
  ): Promise<FolderRecord>;
  moveFolder(
    id: string,
    input: { parentId: string | null },
    ctx: RequestContext,
  ): Promise<FolderRecord>;
  deleteFolder(id: string, ctx: RequestContext): Promise<DeleteFolderResult>;
  trashFolder(id: string, ctx: RequestContext): Promise<FolderRecord>;
  restoreFolder(id: string, ctx: RequestContext): Promise<FolderRecord>;
}
