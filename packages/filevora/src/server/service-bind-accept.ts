import { ServiceRuntime, type ServiceHandle } from './service-runtime.js';

import * as accept from './service-accept.js';

export function bindServiceAccept(): void {
  const runtime = ServiceRuntime.prototype as ServiceHandle;

  runtime.acceptOriginal = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['acceptOriginal']>
  ): ReturnType<ServiceHandle['acceptOriginal']> {
    return accept.acceptOriginal(this, ...args);
  };

  runtime.quarantine = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['quarantine']>
  ): ReturnType<ServiceHandle['quarantine']> {
    return accept.quarantine(this, ...args);
  };

  runtime.runVerifiedUploadPlaceholder = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['runVerifiedUploadPlaceholder']>
  ): ReturnType<ServiceHandle['runVerifiedUploadPlaceholder']> {
    return accept.runVerifiedUploadPlaceholder(this, ...args);
  };

  runtime.readFileAfterVerifiedUpload = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['readFileAfterVerifiedUpload']>
  ): ReturnType<ServiceHandle['readFileAfterVerifiedUpload']> {
    return accept.readFileAfterVerifiedUpload(this, ...args);
  };
}
