import type { HostCore } from './service-host-core.js';
import type { HostDirect } from './service-host-direct.js';
import type { HostSession } from './service-host-session.js';
import type { HostAccept } from './service-host-accept.js';
import type { HostDedupHooks } from './service-host-dedup-hooks.js';
import type { HostRemote } from './service-host-remote.js';
import type { HostDerive } from './service-host-derive.js';
import type { HostJobs } from './service-host-jobs.js';
import type { HostEvents } from './service-host-events.js';
import type { HostProgress } from './service-host-progress.js';
import type { HostRetention } from './service-host-retention.js';
import type { HostRead } from './service-host-read.js';
import type { HostTrash } from './service-host-trash.js';
import type { HostBulk } from './service-host-bulk.js';
import type { HostDelivery } from './service-host-delivery.js';
import type { HostMetadata } from './service-host-metadata.js';

export interface ServiceHost
  extends
    HostCore,
    HostDirect,
    HostSession,
    HostAccept,
    HostDedupHooks,
    HostRemote,
    HostDerive,
    HostJobs,
    HostEvents,
    HostProgress,
    HostRetention,
    HostRead,
    HostTrash,
    HostBulk,
    HostDelivery,
    HostMetadata {}
