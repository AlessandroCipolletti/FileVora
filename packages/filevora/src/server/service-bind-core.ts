import type { AttrInput } from '../telemetry/index.js';
import type { RequestContext } from './request-context.js';

import { ServiceRuntime, type ServiceHandle } from './service-runtime.js';

import * as core from './service-core.js';

export function bindServiceCore(): void {
  const runtime = ServiceRuntime.prototype as ServiceHandle;

  runtime.knownPreset = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['knownPreset']>
  ): ReturnType<ServiceHandle['knownPreset']> {
    return core.knownPreset(this, ...args);
  };

  runtime.traced = function traced<T>(
    this: ServiceHandle,
    ctx: RequestContext | undefined,
    op: string,
    attrs: AttrInput | (() => AttrInput),
    fn: () => Promise<T>,
  ): Promise<T> {
    return core.traced(this, ctx, op, attrs, fn);
  };

  runtime.countTrash = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['countTrash']>
  ): ReturnType<ServiceHandle['countTrash']> {
    return core.countTrash(this, ...args);
  };

  runtime.db = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['db']>
  ): ReturnType<ServiceHandle['db']> {
    return core.db(this, ...args);
  };

  runtime.ensureStorage = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['ensureStorage']>
  ): ReturnType<ServiceHandle['ensureStorage']> {
    return core.ensureStorage(this, ...args);
  };

  runtime.signingKeys = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['signingKeys']>
  ): ReturnType<ServiceHandle['signingKeys']> {
    return core.signingKeys(this, ...args);
  };

  runtime.archiveLimiter = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['archiveLimiter']>
  ): ReturnType<ServiceHandle['archiveLimiter']> {
    return core.archiveLimiter(this, ...args);
  };

  runtime.freshSalt = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['freshSalt']>
  ): ReturnType<ServiceHandle['freshSalt']> {
    return core.freshSalt(this, ...args);
  };

  runtime.secretFor = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['secretFor']>
  ): ReturnType<ServiceHandle['secretFor']> {
    return core.secretFor(this, ...args);
  };

  runtime.locateOriginal = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['locateOriginal']>
  ): ReturnType<ServiceHandle['locateOriginal']> {
    return core.locateOriginal(this, ...args);
  };

  runtime.driver = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['driver']>
  ): ReturnType<ServiceHandle['driver']> {
    return core.driver(this, ...args);
  };

  runtime.deleteAssetObjects = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['deleteAssetObjects']>
  ): ReturnType<ServiceHandle['deleteAssetObjects']> {
    return core.deleteAssetObjects(this, ...args);
  };

  runtime.deleteIfUnshared = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['deleteIfUnshared']>
  ): ReturnType<ServiceHandle['deleteIfUnshared']> {
    return core.deleteIfUnshared(this, ...args);
  };

  runtime.deleteUploadParts = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['deleteUploadParts']>
  ): ReturnType<ServiceHandle['deleteUploadParts']> {
    return core.deleteUploadParts(this, ...args);
  };

  runtime.close = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['close']>
  ): ReturnType<ServiceHandle['close']> {
    return core.close(this, ...args);
  };

  runtime.s3 = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['s3']>
  ): ReturnType<ServiceHandle['s3']> {
    return core.s3(this, ...args);
  };

  runtime.audit = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['audit']>
  ): ReturnType<ServiceHandle['audit']> {
    return core.audit(this, ...args);
  };

  runtime.parentForNewFile = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['parentForNewFile']>
  ): ReturnType<ServiceHandle['parentForNewFile']> {
    return core.parentForNewFile(this, ...args);
  };

  runtime.maxFileBytesFor = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['maxFileBytesFor']>
  ): ReturnType<ServiceHandle['maxFileBytesFor']> {
    return core.maxFileBytesFor(this, ...args);
  };

  runtime.presetName = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['presetName']>
  ): ReturnType<ServiceHandle['presetName']> {
    return core.presetName(this, ...args);
  };

  runtime.wantsDescribe = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['wantsDescribe']>
  ): ReturnType<ServiceHandle['wantsDescribe']> {
    return core.wantsDescribe(this, ...args);
  };

  runtime.contentPath = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['contentPath']>
  ): ReturnType<ServiceHandle['contentPath']> {
    return core.contentPath(this, ...args);
  };

  runtime.touchAccess = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['touchAccess']>
  ): ReturnType<ServiceHandle['touchAccess']> {
    return core.touchAccess(this, ...args);
  };

  runtime.assertRange = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['assertRange']>
  ): ReturnType<ServiceHandle['assertRange']> {
    return core.assertRange(this, ...args);
  };

  runtime.resolvedQuota = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['resolvedQuota']>
  ): ReturnType<ServiceHandle['resolvedQuota']> {
    return core.resolvedQuota(this, ...args);
  };

  runtime.bumpUsageCache = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['bumpUsageCache']>
  ): ReturnType<ServiceHandle['bumpUsageCache']> {
    return core.bumpUsageCache(this, ...args);
  };

  runtime.quotaOwnerId = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['quotaOwnerId']>
  ): ReturnType<ServiceHandle['quotaOwnerId']> {
    return core.quotaOwnerId(this, ...args);
  };

  runtime.assertQuota = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['assertQuota']>
  ): ReturnType<ServiceHandle['assertQuota']> {
    return core.assertQuota(this, ...args);
  };

  runtime.shouldSkipQuotaForReturnExisting = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['shouldSkipQuotaForReturnExisting']>
  ): ReturnType<ServiceHandle['shouldSkipQuotaForReturnExisting']> {
    return core.shouldSkipQuotaForReturnExisting(this, ...args);
  };

  runtime.resolveVisibility = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['resolveVisibility']>
  ): ReturnType<ServiceHandle['resolveVisibility']> {
    return core.resolveVisibility(this, ...args);
  };
}
