import { ServiceRuntime, type ServiceHandle } from './service-runtime.js';

import * as remote from './service-remote.js';

export function bindServiceRemote(): void {
  const runtime = ServiceRuntime.prototype as ServiceHandle;

  runtime.createFromUrl = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['createFromUrl']>
  ): ReturnType<ServiceHandle['createFromUrl']> {
    return remote.createFromUrl(this, ...args);
  };

  runtime.startRemoteImport = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['startRemoteImport']>
  ): ReturnType<ServiceHandle['startRemoteImport']> {
    return remote.startRemoteImport(this, ...args);
  };

  runtime.finishRemote = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['finishRemote']>
  ): ReturnType<ServiceHandle['finishRemote']> {
    return remote.finishRemote(this, ...args);
  };
}
