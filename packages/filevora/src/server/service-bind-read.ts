import { ServiceRuntime, type ServiceHandle } from './service-runtime.js';

import * as read from './service-read.js';

export function bindServiceRead(): void {
  const runtime = ServiceRuntime.prototype as ServiceHandle;

  runtime.get = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['get']>
  ): ReturnType<ServiceHandle['get']> {
    return read.get(this, ...args);
  };

  runtime.readFile = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['readFile']>
  ): ReturnType<ServiceHandle['readFile']> {
    return read.readFile(this, ...args);
  };

  runtime.attachPlaceholders = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['attachPlaceholders']>
  ): ReturnType<ServiceHandle['attachPlaceholders']> {
    return read.attachPlaceholders(this, ...args);
  };

  runtime.getMany = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['getMany']>
  ): ReturnType<ServiceHandle['getMany']> {
    return read.getMany(this, ...args);
  };

  runtime.readMany = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['readMany']>
  ): ReturnType<ServiceHandle['readMany']> {
    return read.readMany(this, ...args);
  };

  runtime.listFileIds = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['listFileIds']>
  ): ReturnType<ServiceHandle['listFileIds']> {
    return read.listFileIds(this, ...args);
  };

  runtime.list = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['list']>
  ): ReturnType<ServiceHandle['list']> {
    return read.list(this, ...args);
  };

  runtime.findDuplicates = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['findDuplicates']>
  ): ReturnType<ServiceHandle['findDuplicates']> {
    return read.findDuplicates(this, ...args);
  };

  runtime.findDuplicatesPage = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['findDuplicatesPage']>
  ): ReturnType<ServiceHandle['findDuplicatesPage']> {
    return read.findDuplicatesPage(this, ...args);
  };

  runtime.duplicateReport = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['duplicateReport']>
  ): ReturnType<ServiceHandle['duplicateReport']> {
    return read.duplicateReport(this, ...args);
  };

  runtime.duplicateReportPage = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['duplicateReportPage']>
  ): ReturnType<ServiceHandle['duplicateReportPage']> {
    return read.duplicateReportPage(this, ...args);
  };

  runtime.listPage = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['listPage']>
  ): ReturnType<ServiceHandle['listPage']> {
    return read.listPage(this, ...args);
  };

  runtime.semanticSearch = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['semanticSearch']>
  ): ReturnType<ServiceHandle['semanticSearch']> {
    return read.semanticSearch(this, ...args);
  };

  runtime.searchSemantic = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['searchSemantic']>
  ): ReturnType<ServiceHandle['searchSemantic']> {
    return read.searchSemantic(this, ...args);
  };

  runtime.listStored = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['listStored']>
  ): ReturnType<ServiceHandle['listStored']> {
    return read.listStored(this, ...args);
  };

  runtime.getUsage = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['getUsage']>
  ): ReturnType<ServiceHandle['getUsage']> {
    return read.getUsage(this, ...args);
  };

  runtime.readUsage = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['readUsage']>
  ): ReturnType<ServiceHandle['readUsage']> {
    return read.readUsage(this, ...args);
  };

  runtime.getUsageAll = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['getUsageAll']>
  ): ReturnType<ServiceHandle['getUsageAll']> {
    return read.getUsageAll(this, ...args);
  };

  runtime.readUsageAll = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['readUsageAll']>
  ): ReturnType<ServiceHandle['readUsageAll']> {
    return read.readUsageAll(this, ...args);
  };
}
