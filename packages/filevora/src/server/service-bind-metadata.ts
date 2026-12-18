import { ServiceRuntime, type ServiceHandle } from './service-runtime.js';

import * as metadata from './service-metadata.js';

export function bindServiceMetadata(): void {
  const runtime = ServiceRuntime.prototype as ServiceHandle;

  runtime.patchAttrs = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['patchAttrs']>
  ): ReturnType<ServiceHandle['patchAttrs']> {
    return metadata.patchAttrs(this, ...args);
  };

  runtime.storeAttrs = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['storeAttrs']>
  ): ReturnType<ServiceHandle['storeAttrs']> {
    return metadata.storeAttrs(this, ...args);
  };

  runtime.replaceTags = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['replaceTags']>
  ): ReturnType<ServiceHandle['replaceTags']> {
    return metadata.replaceTags(this, ...args);
  };

  runtime.tagsOperation = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['tagsOperation']>
  ): ReturnType<ServiceHandle['tagsOperation']> {
    return metadata.tagsOperation(this, ...args);
  };

  runtime.storeReplacedTags = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['storeReplacedTags']>
  ): ReturnType<ServiceHandle['storeReplacedTags']> {
    return metadata.storeReplacedTags(this, ...args);
  };

  runtime.addTags = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['addTags']>
  ): ReturnType<ServiceHandle['addTags']> {
    return metadata.addTags(this, ...args);
  };

  runtime.storeAddedTags = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['storeAddedTags']>
  ): ReturnType<ServiceHandle['storeAddedTags']> {
    return metadata.storeAddedTags(this, ...args);
  };

  runtime.removeTags = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['removeTags']>
  ): ReturnType<ServiceHandle['removeTags']> {
    return metadata.removeTags(this, ...args);
  };

  runtime.storeRemovedTags = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['storeRemovedTags']>
  ): ReturnType<ServiceHandle['storeRemovedTags']> {
    return metadata.storeRemovedTags(this, ...args);
  };

  runtime.setFavorite = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['setFavorite']>
  ): ReturnType<ServiceHandle['setFavorite']> {
    return metadata.setFavorite(this, ...args);
  };

  runtime.storeFavorite = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['storeFavorite']>
  ): ReturnType<ServiceHandle['storeFavorite']> {
    return metadata.storeFavorite(this, ...args);
  };

  runtime.setLibraryHidden = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['setLibraryHidden']>
  ): ReturnType<ServiceHandle['setLibraryHidden']> {
    return metadata.setLibraryHidden(this, ...args);
  };

  runtime.storeLibraryHidden = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['storeLibraryHidden']>
  ): ReturnType<ServiceHandle['storeLibraryHidden']> {
    return metadata.storeLibraryHidden(this, ...args);
  };

  runtime.createTextFile = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['createTextFile']>
  ): ReturnType<ServiceHandle['createTextFile']> {
    return metadata.createTextFile(this, ...args);
  };

  runtime.storeTextFile = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['storeTextFile']>
  ): ReturnType<ServiceHandle['storeTextFile']> {
    return metadata.storeTextFile(this, ...args);
  };

  runtime.setVisibility = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['setVisibility']>
  ): ReturnType<ServiceHandle['setVisibility']> {
    return metadata.setVisibility(this, ...args);
  };

  runtime.storeVisibility = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['storeVisibility']>
  ): ReturnType<ServiceHandle['storeVisibility']> {
    return metadata.storeVisibility(this, ...args);
  };

  runtime.describeFile = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['describeFile']>
  ): ReturnType<ServiceHandle['describeFile']> {
    return metadata.describeFile(this, ...args);
  };

  runtime.hasReadyOptimized = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['hasReadyOptimized']>
  ): ReturnType<ServiceHandle['hasReadyOptimized']> {
    return metadata.hasReadyOptimized(this, ...args);
  };

  runtime.markDescribe = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['markDescribe']>
  ): ReturnType<ServiceHandle['markDescribe']> {
    return metadata.markDescribe(this, ...args);
  };

  runtime.finishDescribe = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['finishDescribe']>
  ): ReturnType<ServiceHandle['finishDescribe']> {
    return metadata.finishDescribe(this, ...args);
  };

  runtime.setFocus = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['setFocus']>
  ): ReturnType<ServiceHandle['setFocus']> {
    return metadata.setFocus(this, ...args);
  };

  runtime.renameFile = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['renameFile']>
  ): ReturnType<ServiceHandle['renameFile']> {
    return metadata.renameFile(this, ...args);
  };

  runtime.moveFile = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['moveFile']>
  ): ReturnType<ServiceHandle['moveFile']> {
    return metadata.moveFile(this, ...args);
  };

  runtime.moveFileParent = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['moveFileParent']>
  ): ReturnType<ServiceHandle['moveFileParent']> {
    return metadata.moveFileParent(this, ...args);
  };

  runtime.createFolder = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['createFolder']>
  ): ReturnType<ServiceHandle['createFolder']> {
    return metadata.createFolder(this, ...args);
  };

  runtime.listFolders = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['listFolders']>
  ): ReturnType<ServiceHandle['listFolders']> {
    return metadata.listFolders(this, ...args);
  };

  runtime.listFolderContents = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['listFolderContents']>
  ): ReturnType<ServiceHandle['listFolderContents']> {
    return metadata.listFolderContents(this, ...args);
  };

  runtime.renameFolder = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['renameFolder']>
  ): ReturnType<ServiceHandle['renameFolder']> {
    return metadata.renameFolder(this, ...args);
  };

  runtime.moveFolder = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['moveFolder']>
  ): ReturnType<ServiceHandle['moveFolder']> {
    return metadata.moveFolder(this, ...args);
  };

  runtime.deleteFolder = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['deleteFolder']>
  ): ReturnType<ServiceHandle['deleteFolder']> {
    return metadata.deleteFolder(this, ...args);
  };

  runtime.trashFolder = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['trashFolder']>
  ): ReturnType<ServiceHandle['trashFolder']> {
    return metadata.trashFolder(this, ...args);
  };

  runtime.restoreFolder = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['restoreFolder']>
  ): ReturnType<ServiceHandle['restoreFolder']> {
    return metadata.restoreFolder(this, ...args);
  };
}
