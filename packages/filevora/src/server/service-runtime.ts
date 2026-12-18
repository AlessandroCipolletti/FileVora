import type { ArchiveStreamLimiter } from '../archive/stream-limit.js';
import type { ChildProcess } from 'node:child_process';
import type { ResolvedConfig } from '../config/load.js';
import type { Sql } from '../metadata/sqlite.js';
import type { StorageDriver } from '../types/index.js';
import { QueryVectorCache } from '../search/query-cache.js';
import { type Telemetry, telemetryFor } from '../telemetry/index.js';

import type { ServiceHost } from './service-host.js';

export class ServiceRuntime {
  sql: Sql | undefined;
  sqlOpening: Promise<Sql> | undefined;
  storage: StorageDriver | undefined;
  storageReady = false;
  secret: string | undefined;
  worker: ChildProcess | undefined;
  remoteProgress = new Map<
    string,
    { received: number; total: number | null }
  >();
  remoteStops = new Set<AbortController>();
  /** In-flight URL imports; `close()` waits for them after aborting. */
  remoteTasks = new Set<Promise<void>>();
  archiveStreamLimiter: ArchiveStreamLimiter | undefined;
  readonly queryVectors = new QueryVectorCache();
  constructor(readonly config: ResolvedConfig) {}
  /** Telemetry handle for this config (ADR 0037). A WeakMap lookup; the no-op when disabled. */
  get tel(): Telemetry {
    return telemetryFor(this.config);
  }
}

export type ServiceHandle = ServiceRuntime & ServiceHost;
