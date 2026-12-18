import { ServiceRuntime, type ServiceHandle } from './service-runtime.js';

import * as events from './service-events.js';

export function bindServiceEvents(): void {
  const runtime = ServiceRuntime.prototype as ServiceHandle;

  runtime.replayEvents = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['replayEvents']>
  ): ReturnType<ServiceHandle['replayEvents']> {
    return events.replayEvents(this, ...args);
  };

  runtime.replayToWebhook = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['replayToWebhook']>
  ): ReturnType<ServiceHandle['replayToWebhook']> {
    return events.replayToWebhook(this, ...args);
  };

  runtime.listEvents = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['listEvents']>
  ): ReturnType<ServiceHandle['listEvents']> {
    return events.listEvents(this, ...args);
  };

  runtime.eventWaitMs = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['eventWaitMs']>
  ): ReturnType<ServiceHandle['eventWaitMs']> {
    return events.eventWaitMs(this, ...args);
  };

  runtime.firstWatchPage = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['firstWatchPage']>
  ): ReturnType<ServiceHandle['firstWatchPage']> {
    return events.firstWatchPage(this, ...args);
  };

  runtime.queryEvents = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['queryEvents']>
  ): ReturnType<ServiceHandle['queryEvents']> {
    return events.queryEvents(this, ...args);
  };

  runtime.eventSettleWindowMs = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['eventSettleWindowMs']>
  ): ReturnType<ServiceHandle['eventSettleWindowMs']> {
    return events.eventSettleWindowMs(this, ...args);
  };

  runtime.waitForEvents = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['waitForEvents']>
  ): ReturnType<ServiceHandle['waitForEvents']> {
    return events.waitForEvents(this, ...args);
  };

  runtime.requeryEvents = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['requeryEvents']>
  ): ReturnType<ServiceHandle['requeryEvents']> {
    return events.requeryEvents(this, ...args);
  };

  runtime.watchEvents = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['watchEvents']>
  ): ReturnType<ServiceHandle['watchEvents']> {
    return events.watchEvents(this, ...args);
  };

  runtime.recordLifecycleEvent = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['recordLifecycleEvent']>
  ): ReturnType<ServiceHandle['recordLifecycleEvent']> {
    return events.recordLifecycleEvent(this, ...args);
  };

  runtime.deliverLifecycleEvent = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['deliverLifecycleEvent']>
  ): ReturnType<ServiceHandle['deliverLifecycleEvent']> {
    return events.deliverLifecycleEvent(this, ...args);
  };

  runtime.queueTrashWebhook = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['queueTrashWebhook']>
  ): ReturnType<ServiceHandle['queueTrashWebhook']> {
    return events.queueTrashWebhook(this, ...args);
  };

  runtime.checkedWebhook = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['checkedWebhook']>
  ): ReturnType<ServiceHandle['checkedWebhook']> {
    return events.checkedWebhook(this, ...args);
  };

  runtime.queueWebhook = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['queueWebhook']>
  ): ReturnType<ServiceHandle['queueWebhook']> {
    return events.queueWebhook(this, ...args);
  };
}
