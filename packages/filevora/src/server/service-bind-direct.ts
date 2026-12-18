import { ServiceRuntime, type ServiceHandle } from './service-runtime.js';

import * as direct from './service-direct.js';

export function bindServiceDirect(): void {
  const runtime = ServiceRuntime.prototype as ServiceHandle;

  runtime.createDirectUpload = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['createDirectUpload']>
  ): ReturnType<ServiceHandle['createDirectUpload']> {
    return direct.createDirectUpload(this, ...args);
  };

  runtime.grantDirectUpload = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['grantDirectUpload']>
  ): ReturnType<ServiceHandle['grantDirectUpload']> {
    return direct.grantDirectUpload(this, ...args);
  };

  runtime.completeDirectUpload = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['completeDirectUpload']>
  ): ReturnType<ServiceHandle['completeDirectUpload']> {
    return direct.completeDirectUpload(this, ...args);
  };

  runtime.meteredUpload = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['meteredUpload']>
  ): ReturnType<ServiceHandle['meteredUpload']> {
    return direct.meteredUpload(this, ...args);
  };

  runtime.verifyDirectUpload = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['verifyDirectUpload']>
  ): ReturnType<ServiceHandle['verifyDirectUpload']> {
    return direct.verifyDirectUpload(this, ...args);
  };

  runtime.completeS3 = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['completeS3']>
  ): ReturnType<ServiceHandle['completeS3']> {
    return direct.completeS3(this, ...args);
  };
}
