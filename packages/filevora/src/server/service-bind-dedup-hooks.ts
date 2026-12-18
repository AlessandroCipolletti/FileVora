import { ServiceRuntime, type ServiceHandle } from './service-runtime.js';

import * as dedupHooks from './service-dedup-hooks.js';

export function bindServiceDedupHooks(): void {
  const runtime = ServiceRuntime.prototype as ServiceHandle;

  runtime.tryInstantDedupOnCreate = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['tryInstantDedupOnCreate']>
  ): ReturnType<ServiceHandle['tryInstantDedupOnCreate']> {
    return dedupHooks.tryInstantDedupOnCreate(this, ...args);
  };

  runtime.dedupOnDuplicateFromMeta = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['dedupOnDuplicateFromMeta']>
  ): ReturnType<ServiceHandle['dedupOnDuplicateFromMeta']> {
    return dedupHooks.dedupOnDuplicateFromMeta(this, ...args);
  };

  runtime.runDedupIfConfigured = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['runDedupIfConfigured']>
  ): ReturnType<ServiceHandle['runDedupIfConfigured']> {
    return dedupHooks.runDedupIfConfigured(this, ...args);
  };

  runtime.finishDedupedUpload = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['finishDedupedUpload']>
  ): ReturnType<ServiceHandle['finishDedupedUpload']> {
    return dedupHooks.finishDedupedUpload(this, ...args);
  };

  runtime.recordDedupTelemetry = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['recordDedupTelemetry']>
  ): ReturnType<ServiceHandle['recordDedupTelemetry']> {
    return dedupHooks.recordDedupTelemetry(this, ...args);
  };

  runtime.emitDedupWebhooks = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['emitDedupWebhooks']>
  ): ReturnType<ServiceHandle['emitDedupWebhooks']> {
    return dedupHooks.emitDedupWebhooks(this, ...args);
  };
}
