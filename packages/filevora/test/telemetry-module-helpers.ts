import { after, before, beforeEach } from 'node:test';
import { telemetryFor } from '../dist/telemetry/index.js';
import type { ResolvedTelemetry } from '../dist/telemetry/types.js';
import { installContextManager, memoryTracing } from './telemetry-helpers.ts';

const DEFAULTS: ResolvedTelemetry = {
  enabled: true,
  recordIds: true,
  recordTenant: false,
  metricTenantAttribute: false,
  segmentSpans: false,
  propagateWebhooks: false,
};

function handleWith(
  settings: Partial<ResolvedTelemetry>,
  env = 'test',
): ReturnType<typeof telemetryFor> {
  return telemetryFor({ env, telemetry: { ...DEFAULTS, ...settings } });
}

let restoreContext: () => void;
const tracing = memoryTracing();

before(() => {
  restoreContext = installContextManager();
});

after(async () => {
  await tracing.shutdown();
  restoreContext();
});

beforeEach(() => tracing.reset());

export { DEFAULTS, handleWith, tracing };
