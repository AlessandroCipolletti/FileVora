import { ServiceRuntime, type ServiceHandle } from './service-runtime.js';

import * as retention from './service-retention.js';

export function bindServiceRetention(): void {
  const runtime = ServiceRuntime.prototype as ServiceHandle;

  runtime.retentionSweep = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['retentionSweep']>
  ): ReturnType<ServiceHandle['retentionSweep']> {
    return retention.retentionSweep(this, ...args);
  };

  runtime.retentionCleanupAll = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['retentionCleanupAll']>
  ): ReturnType<ServiceHandle['retentionCleanupAll']> {
    return retention.retentionCleanupAll(this, ...args);
  };

  runtime.runRetentionCleanup = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['runRetentionCleanup']>
  ): ReturnType<ServiceHandle['runRetentionCleanup']> {
    return retention.runRetentionCleanup(this, ...args);
  };
}
