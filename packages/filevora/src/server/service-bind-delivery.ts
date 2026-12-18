import { ServiceRuntime, type ServiceHandle } from './service-runtime.js';

import * as delivery from './service-delivery.js';

export function bindServiceDelivery(): void {
  const runtime = ServiceRuntime.prototype as ServiceHandle;

  runtime.getDeliveryUrls = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['getDeliveryUrls']>
  ): ReturnType<ServiceHandle['getDeliveryUrls']> {
    return delivery.getDeliveryUrls(this, ...args);
  };

  runtime.mintDeliveryUrls = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['mintDeliveryUrls']>
  ): ReturnType<ServiceHandle['mintDeliveryUrls']> {
    return delivery.mintDeliveryUrls(this, ...args);
  };

  runtime.openOriginal = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['openOriginal']>
  ): ReturnType<ServiceHandle['openOriginal']> {
    return delivery.openOriginal(this, ...args);
  };

  runtime.readOriginal = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['readOriginal']>
  ): ReturnType<ServiceHandle['readOriginal']> {
    return delivery.readOriginal(this, ...args);
  };

  runtime.openPublic = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['openPublic']>
  ): ReturnType<ServiceHandle['openPublic']> {
    return delivery.openPublic(this, ...args);
  };

  runtime.readPublic = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['readPublic']>
  ): ReturnType<ServiceHandle['readPublic']> {
    return delivery.readPublic(this, ...args);
  };

  runtime.openHlsPrivate = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['openHlsPrivate']>
  ): ReturnType<ServiceHandle['openHlsPrivate']> {
    return delivery.openHlsPrivate(this, ...args);
  };

  runtime.openHlsByToken = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['openHlsByToken']>
  ): ReturnType<ServiceHandle['openHlsByToken']> {
    return delivery.openHlsByToken(this, ...args);
  };

  runtime.openHlsPublic = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['openHlsPublic']>
  ): ReturnType<ServiceHandle['openHlsPublic']> {
    return delivery.openHlsPublic(this, ...args);
  };

  runtime.serveHlsTraced = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['serveHlsTraced']>
  ): ReturnType<ServiceHandle['serveHlsTraced']> {
    return delivery.serveHlsTraced(this, ...args);
  };

  runtime.openHlsByFile = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['openHlsByFile']>
  ): ReturnType<ServiceHandle['openHlsByFile']> {
    return delivery.openHlsByFile(this, ...args);
  };

  runtime.getHlsUrl = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['getHlsUrl']>
  ): ReturnType<ServiceHandle['getHlsUrl']> {
    return delivery.getHlsUrl(this, ...args);
  };

  runtime.signHlsUrl = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['signHlsUrl']>
  ): ReturnType<ServiceHandle['signHlsUrl']> {
    return delivery.signHlsUrl(this, ...args);
  };

  runtime.getHlsInfo = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['getHlsInfo']>
  ): ReturnType<ServiceHandle['getHlsInfo']> {
    return delivery.getHlsInfo(this, ...args);
  };

  runtime.readHlsInfo = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['readHlsInfo']>
  ): ReturnType<ServiceHandle['readHlsInfo']> {
    return delivery.readHlsInfo(this, ...args);
  };

  runtime.serveHls = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['serveHls']>
  ): ReturnType<ServiceHandle['serveHls']> {
    return delivery.serveHls(this, ...args);
  };

  runtime.signUrl = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['signUrl']>
  ): ReturnType<ServiceHandle['signUrl']> {
    return delivery.signUrl(this, ...args);
  };

  runtime.signContentUrl = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['signContentUrl']>
  ): ReturnType<ServiceHandle['signContentUrl']> {
    return delivery.signContentUrl(this, ...args);
  };

  runtime.signProxyUrl = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['signProxyUrl']>
  ): ReturnType<ServiceHandle['signProxyUrl']> {
    return delivery.signProxyUrl(this, ...args);
  };

  runtime.mintDownloadTicket = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['mintDownloadTicket']>
  ): ReturnType<ServiceHandle['mintDownloadTicket']> {
    return delivery.mintDownloadTicket(this, ...args);
  };

  runtime.signDownloadTicket = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['signDownloadTicket']>
  ): ReturnType<ServiceHandle['signDownloadTicket']> {
    return delivery.signDownloadTicket(this, ...args);
  };

  runtime.revokeUrls = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['revokeUrls']>
  ): ReturnType<ServiceHandle['revokeUrls']> {
    return delivery.revokeUrls(this, ...args);
  };

  runtime.rotateUrlSalt = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['rotateUrlSalt']>
  ): ReturnType<ServiceHandle['rotateUrlSalt']> {
    return delivery.rotateUrlSalt(this, ...args);
  };

  runtime.openTextContent = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['openTextContent']>
  ): ReturnType<ServiceHandle['openTextContent']> {
    return delivery.openTextContent(this, ...args);
  };

  runtime.readDeliveredObject = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['readDeliveredObject']>
  ): ReturnType<ServiceHandle['readDeliveredObject']> {
    return delivery.readDeliveredObject(this, ...args);
  };
}
