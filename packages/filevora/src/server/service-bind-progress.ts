import { ServiceRuntime, type ServiceHandle } from './service-runtime.js';

import * as progress from './service-progress.js';

export function bindServiceProgress(): void {
  const runtime = ServiceRuntime.prototype as ServiceHandle;

  runtime.uploadPercent = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['uploadPercent']>
  ): ReturnType<ServiceHandle['uploadPercent']> {
    return progress.uploadPercent(this, ...args);
  };

  runtime.progressVersions = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['progressVersions']>
  ): ReturnType<ServiceHandle['progressVersions']> {
    return progress.progressVersions(this, ...args);
  };

  runtime.processingSnapshot = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['processingSnapshot']>
  ): ReturnType<ServiceHandle['processingSnapshot']> {
    return progress.processingSnapshot(this, ...args);
  };

  runtime.snapshotProgress = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['snapshotProgress']>
  ): ReturnType<ServiceHandle['snapshotProgress']> {
    return progress.snapshotProgress(this, ...args);
  };

  runtime.watchProgress = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['watchProgress']>
  ): ReturnType<ServiceHandle['watchProgress']> {
    return progress.watchProgress(this, ...args);
  };

  runtime.touch = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['touch']>
  ): ReturnType<ServiceHandle['touch']> {
    return progress.touch(this, ...args);
  };

  runtime.doctor = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['doctor']>
  ): ReturnType<ServiceHandle['doctor']> {
    return progress.doctor(this, ...args);
  };

  runtime.migrate = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['migrate']>
  ): ReturnType<ServiceHandle['migrate']> {
    return progress.migrate(this, ...args);
  };

  runtime.listPresets = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['listPresets']>
  ): ReturnType<ServiceHandle['listPresets']> {
    return progress.listPresets(this, ...args);
  };
}
