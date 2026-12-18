import { ServiceRuntime, type ServiceHandle } from './service-runtime.js';

import * as jobs from './service-jobs.js';

export function bindServiceJobs(): void {
  const runtime = ServiceRuntime.prototype as ServiceHandle;

  runtime.process = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['process']>
  ): ReturnType<ServiceHandle['process']> {
    return jobs.process(this, ...args);
  };

  runtime.queueProcess = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['queueProcess']>
  ): ReturnType<ServiceHandle['queueProcess']> {
    return jobs.queueProcess(this, ...args);
  };

  runtime.cancelJob = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['cancelJob']>
  ): ReturnType<ServiceHandle['cancelJob']> {
    return jobs.cancelJob(this, ...args);
  };

  runtime.stopJob = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['stopJob']>
  ): ReturnType<ServiceHandle['stopJob']> {
    return jobs.stopJob(this, ...args);
  };

  runtime.listJobs = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['listJobs']>
  ): ReturnType<ServiceHandle['listJobs']> {
    return jobs.listJobs(this, ...args);
  };

  runtime.retryJob = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['retryJob']>
  ): ReturnType<ServiceHandle['retryJob']> {
    return jobs.retryJob(this, ...args);
  };

  runtime.retryFailedJob = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['retryFailedJob']>
  ): ReturnType<ServiceHandle['retryFailedJob']> {
    return jobs.retryFailedJob(this, ...args);
  };

  runtime.retryJobs = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['retryJobs']>
  ): ReturnType<ServiceHandle['retryJobs']> {
    return jobs.retryJobs(this, ...args);
  };

  runtime.retryMatchingJobs = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['retryMatchingJobs']>
  ): ReturnType<ServiceHandle['retryMatchingJobs']> {
    return jobs.retryMatchingJobs(this, ...args);
  };

  runtime.reprocessFile = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['reprocessFile']>
  ): ReturnType<ServiceHandle['reprocessFile']> {
    return jobs.reprocessFile(this, ...args);
  };

  runtime.requeueFile = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['requeueFile']>
  ): ReturnType<ServiceHandle['requeueFile']> {
    return jobs.requeueFile(this, ...args);
  };

  runtime.getJob = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['getJob']>
  ): ReturnType<ServiceHandle['getJob']> {
    return jobs.getJob(this, ...args);
  };

  runtime.readJob = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['readJob']>
  ): ReturnType<ServiceHandle['readJob']> {
    return jobs.readJob(this, ...args);
  };

  runtime.ensureWorker = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['ensureWorker']>
  ): ReturnType<ServiceHandle['ensureWorker']> {
    return jobs.ensureWorker(this, ...args);
  };

  runtime.dispatchMarkedQueued = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['dispatchMarkedQueued']>
  ): ReturnType<ServiceHandle['dispatchMarkedQueued']> {
    return jobs.dispatchMarkedQueued(this, ...args);
  };

  runtime.dispatchJob = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['dispatchJob']>
  ): ReturnType<ServiceHandle['dispatchJob']> {
    return jobs.dispatchJob(this, ...args);
  };

  runtime.retryLinks = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['retryLinks']>
  ): ReturnType<ServiceHandle['retryLinks']> {
    return jobs.retryLinks(this, ...args);
  };

  runtime.enqueuePreset = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['enqueuePreset']>
  ): ReturnType<ServiceHandle['enqueuePreset']> {
    return jobs.enqueuePreset(this, ...args);
  };

  runtime.hlsOptionsFor = function (
    this: ServiceHandle,
    ...args: Parameters<ServiceHandle['hlsOptionsFor']>
  ): ReturnType<ServiceHandle['hlsOptionsFor']> {
    return jobs.hlsOptionsFor(this, ...args);
  };
}
