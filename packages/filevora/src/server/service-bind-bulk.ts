import { ServiceRuntime, type ServiceHandle } from './service-runtime.js';

import * as bulk from './service-bulk.js';

export function bindServiceBulk(): void {
  const runtime = ServiceRuntime.prototype as ServiceHandle;

  runtime.bulk = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['bulk']>
  ): ReturnType<ServiceHandle['bulk']> {
    return bulk.bulk(this, ...args);
  };

  runtime.getBulk = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['getBulk']>
  ): ReturnType<ServiceHandle['getBulk']> {
    return bulk.getBulk(this, ...args);
  };

  runtime.createArchive = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['createArchive']>
  ): ReturnType<ServiceHandle['createArchive']> {
    return bulk.createArchive(this, ...args);
  };

  runtime.getArchive = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['getArchive']>
  ): ReturnType<ServiceHandle['getArchive']> {
    return bulk.getArchive(this, ...args);
  };

  runtime.cancelArchive = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['cancelArchive']>
  ): ReturnType<ServiceHandle['cancelArchive']> {
    return bulk.cancelArchive(this, ...args);
  };

  runtime.openArchiveStream = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['openArchiveStream']>
  ): ReturnType<ServiceHandle['openArchiveStream']> {
    return bulk.openArchiveStream(this, ...args);
  };

  runtime.runBulk = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['runBulk']>
  ): ReturnType<ServiceHandle['runBulk']> {
    return bulk.runBulk(this, ...args);
  };

  runtime.bulkSyncPage = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['bulkSyncPage']>
  ): ReturnType<ServiceHandle['bulkSyncPage']> {
    return bulk.bulkSyncPage(this, ...args);
  };

  runtime.bulkParamsJson = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['bulkParamsJson']>
  ): ReturnType<ServiceHandle['bulkParamsJson']> {
    return bulk.bulkParamsJson(this, ...args);
  };

  runtime.startBulkAsync = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['startBulkAsync']>
  ): ReturnType<ServiceHandle['startBulkAsync']> {
    return bulk.startBulkAsync(this, ...args);
  };

  runtime.runBatchFileOp = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['runBatchFileOp']>
  ): ReturnType<ServiceHandle['runBatchFileOp']> {
    return bulk.runBatchFileOp(this, ...args);
  };
}
