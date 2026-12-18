import { ServiceRuntime, type ServiceHandle } from './service-runtime.js';

import * as derive from './service-derive.js';

export function bindServiceDerive(): void {
  const runtime = ServiceRuntime.prototype as ServiceHandle;

  runtime.mergePdfs = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['mergePdfs']>
  ): ReturnType<ServiceHandle['mergePdfs']> {
    return derive.mergePdfs(this, ...args);
  };

  runtime.queuePdfMerge = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['queuePdfMerge']>
  ): ReturnType<ServiceHandle['queuePdfMerge']> {
    return derive.queuePdfMerge(this, ...args);
  };

  runtime.splitPdf = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['splitPdf']>
  ): ReturnType<ServiceHandle['splitPdf']> {
    return derive.splitPdf(this, ...args);
  };

  runtime.queuePdfSplit = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['queuePdfSplit']>
  ): ReturnType<ServiceHandle['queuePdfSplit']> {
    return derive.queuePdfSplit(this, ...args);
  };

  runtime.insertQueuedPdf = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['insertQueuedPdf']>
  ): ReturnType<ServiceHandle['insertQueuedPdf']> {
    return derive.insertQueuedPdf(this, ...args);
  };

  runtime.transform = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['transform']>
  ): ReturnType<ServiceHandle['transform']> {
    return derive.transform(this, ...args);
  };

  runtime.queueTransform = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['queueTransform']>
  ): ReturnType<ServiceHandle['queueTransform']> {
    return derive.queueTransform(this, ...args);
  };

  runtime.normalize = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['normalize']>
  ): ReturnType<ServiceHandle['normalize']> {
    return derive.normalize(this, ...args);
  };
}
