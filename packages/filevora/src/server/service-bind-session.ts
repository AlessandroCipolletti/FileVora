import { ServiceRuntime, type ServiceHandle } from './service-runtime.js';

import * as session from './service-session.js';

export function bindServiceSession(): void {
  const runtime = ServiceRuntime.prototype as ServiceHandle;

  runtime.createUpload = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['createUpload']>
  ): ReturnType<ServiceHandle['createUpload']> {
    return session.createUpload(this, ...args);
  };

  runtime.openUploadSession = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['openUploadSession']>
  ): ReturnType<ServiceHandle['openUploadSession']> {
    return session.openUploadSession(this, ...args);
  };

  runtime.partUploadUrls = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['partUploadUrls']>
  ): ReturnType<ServiceHandle['partUploadUrls']> {
    return session.partUploadUrls(this, ...args);
  };

  runtime.signSessionParts = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['signSessionParts']>
  ): ReturnType<ServiceHandle['signSessionParts']> {
    return session.signSessionParts(this, ...args);
  };

  runtime.getUpload = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['getUpload']>
  ): ReturnType<ServiceHandle['getUpload']> {
    return session.getUpload(this, ...args);
  };

  runtime.writePart = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['writePart']>
  ): ReturnType<ServiceHandle['writePart']> {
    return session.writePart(this, ...args);
  };

  runtime.storePart = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['storePart']>
  ): ReturnType<ServiceHandle['storePart']> {
    return session.storePart(this, ...args);
  };

  runtime.completeUpload = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['completeUpload']>
  ): ReturnType<ServiceHandle['completeUpload']> {
    return session.completeUpload(this, ...args);
  };

  runtime.assembleUpload = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['assembleUpload']>
  ): ReturnType<ServiceHandle['assembleUpload']> {
    return session.assembleUpload(this, ...args);
  };

  runtime.abortUpload = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['abortUpload']>
  ): ReturnType<ServiceHandle['abortUpload']> {
    return session.abortUpload(this, ...args);
  };

  runtime.abortSession = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['abortSession']>
  ): ReturnType<ServiceHandle['abortSession']> {
    return session.abortSession(this, ...args);
  };

  runtime.mapSession = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['mapSession']>
  ): ReturnType<ServiceHandle['mapSession']> {
    return session.mapSession(this, ...args);
  };

  runtime.requireSession = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['requireSession']>
  ): ReturnType<ServiceHandle['requireSession']> {
    return session.requireSession(this, ...args);
  };

  runtime.assertSessionOpen = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['assertSessionOpen']>
  ): ReturnType<ServiceHandle['assertSessionOpen']> {
    return session.assertSessionOpen(this, ...args);
  };
}
