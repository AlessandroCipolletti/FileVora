import { ServiceRuntime, type ServiceHandle } from './service-runtime.js';

import * as trash from './service-trash.js';

export function bindServiceTrash(): void {
  const runtime = ServiceRuntime.prototype as ServiceHandle;

  runtime.purgeFile = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['purgeFile']>
  ): ReturnType<ServiceHandle['purgeFile']> {
    return trash.purgeFile(this, ...args);
  };

  runtime.delete = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['delete']>
  ): ReturnType<ServiceHandle['delete']> {
    return trash.deleteOwned(this, ...args);
  };

  runtime.deleteFile = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['deleteFile']>
  ): ReturnType<ServiceHandle['deleteFile']> {
    return trash.deleteFile(this, ...args);
  };

  runtime.trash = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['trash']>
  ): ReturnType<ServiceHandle['trash']> {
    return trash.trash(this, ...args);
  };

  runtime.trashFile = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['trashFile']>
  ): ReturnType<ServiceHandle['trashFile']> {
    return trash.trashFile(this, ...args);
  };

  runtime.restore = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['restore']>
  ): ReturnType<ServiceHandle['restore']> {
    return trash.restore(this, ...args);
  };

  runtime.restoreFile = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['restoreFile']>
  ): ReturnType<ServiceHandle['restoreFile']> {
    return trash.restoreFile(this, ...args);
  };

  runtime.purge = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['purge']>
  ): ReturnType<ServiceHandle['purge']> {
    return trash.purge(this, ...args);
  };

  runtime.purgeOne = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['purgeOne']>
  ): ReturnType<ServiceHandle['purgeOne']> {
    return trash.purgeOne(this, ...args);
  };

  runtime.emptyTrash = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['emptyTrash']>
  ): ReturnType<ServiceHandle['emptyTrash']> {
    return trash.emptyTrash(this, ...args);
  };

  runtime.purgeTrash = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['purgeTrash']>
  ): ReturnType<ServiceHandle['purgeTrash']> {
    return trash.purgeTrash(this, ...args);
  };

  runtime.purgeExpiredTrash = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['purgeExpiredTrash']>
  ): ReturnType<ServiceHandle['purgeExpiredTrash']> {
    return trash.purgeExpiredTrash(this, ...args);
  };

  runtime.purgeExpired = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['purgeExpired']>
  ): ReturnType<ServiceHandle['purgeExpired']> {
    return trash.purgeExpired(this, ...args);
  };

  runtime.trashStats = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['trashStats']>
  ): ReturnType<ServiceHandle['trashStats']> {
    return trash.trashStats(this, ...args);
  };

  runtime.trashMany = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['trashMany']>
  ): ReturnType<ServiceHandle['trashMany']> {
    return trash.trashMany(this, ...args);
  };

  runtime.restoreMany = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['restoreMany']>
  ): ReturnType<ServiceHandle['restoreMany']> {
    return trash.restoreMany(this, ...args);
  };

  runtime.cancelJobsForTrashedFile = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['cancelJobsForTrashedFile']>
  ): ReturnType<ServiceHandle['cancelJobsForTrashedFile']> {
    return trash.cancelJobsForTrashedFile(this, ...args);
  };

  runtime.resumeHlsAfterRestore = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['resumeHlsAfterRestore']>
  ): ReturnType<ServiceHandle['resumeHlsAfterRestore']> {
    return trash.resumeHlsAfterRestore(this, ...args);
  };

  runtime.resumeProcessingAfterRestore = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['resumeProcessingAfterRestore']>
  ): ReturnType<ServiceHandle['resumeProcessingAfterRestore']> {
    return trash.resumeProcessingAfterRestore(this, ...args);
  };
}
