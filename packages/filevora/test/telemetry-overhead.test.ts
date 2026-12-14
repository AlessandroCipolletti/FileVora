import assert from 'node:assert/strict';
import { test } from 'node:test';
import { metrics, trace } from '@opentelemetry/api';
import { telemetryFor } from '../dist/telemetry/index.js';

/**
 * Prompt test 2 (CI guard): with `@opentelemetry/api` installed and no SDK,
 * a Filevora span costs a few hundred nanoseconds. The bound below (20 µs per
 * call, thread CPU time, cheapest of 20 batches of 10 000 calls) is
 * deliberately loose so a slow, shared CI runner never flakes; the
 * measured numbers are in docs/benchmarks/observability.md
 * (`scripts/bench-telemetry.ts`). This guards against an accidental
 * per-call cost (attribute building, allocations, SDK lookups) on the
 * default path, not against small regressions.
 */

const BATCH = 10_000;
const BATCHES = 20;
const CALLS = BATCH * BATCHES;

/**
 * CPU time of this thread in nanoseconds (`process.threadCpuUsage`, Node
 * >= 23.9; whole-process `cpuUsage` before). Time spent descheduled while
 * other test files run in parallel is not counted.
 */
function cpuNs(): number {
  const usage =
    (
      process as { threadCpuUsage?: () => NodeJS.CpuUsage }
    ).threadCpuUsage?.() ?? process.cpuUsage();
  return (usage.user + usage.system) * 1000;
}
// The plan asked for 5 µs. On the maintainer's machine the cheapest batch
// measured 0.45 µs alone but 2.2-3.1 µs in thread CPU time inside the full
// parallel suite (efficiency cores, cache contention), too close to 5 µs for
// slower CI runners. 20 µs still catches a per-call provider lookup, module
// load, or attribute building on the default path.
const BOUND_NS = 20_000;

test('API without SDK: span() and metric call sites stay below the CI bound and never build attributes', async () => {
  trace.disable();
  metrics.disable();
  const tel = telemetryFor({
    env: 'production',
    telemetry: {
      enabled: true,
      recordIds: true,
      recordTenant: false,
      metricTenantAttribute: false,
      segmentSpans: false,
      propagateWebhooks: false,
    },
  });
  assert.equal(tel.active, true, 'the API is installed');
  assert.equal(tel.metering, false, 'no meter provider registered');

  let thunkCalls = 0;
  const attrs = () => {
    thunkCalls += 1;
    return { 'filevora.count': 1 };
  };
  const body = () => 1;

  // Warm-up (JIT), then the measured loops. The full suite runs test files in
  // parallel, so wall-clock time would measure CPU contention as much as
  // Filevora (a first version measured 7 µs in the full suite and 0.45 µs
  // alone). CPU time of this thread, in short batches, cheapest batch wins:
  // cache misses and GC inflate some batches, never all of them.
  for (let i = 0; i < 10_000; i += 1) {
    await tel.span('filevora.upload.assemble', attrs, body);
  }
  let sum = 0;
  let spanNs = Infinity;
  for (let batch = 0; batch < BATCHES; batch += 1) {
    const start = cpuNs();
    for (let i = 0; i < BATCH; i += 1) {
      sum += await tel.span('filevora.upload.assemble', attrs, body);
    }
    spanNs = Math.min(spanNs, (cpuNs() - start) / BATCH);
  }

  let countNs = Infinity;
  for (let batch = 0; batch < BATCHES; batch += 1) {
    const start = cpuNs();
    for (let i = 0; i < BATCH; i += 1) {
      // The call-site pattern: attributes are built only when metering.
      if (tel.metering) {
        tel.count('filevora.upload.count', 1, {
          'filevora.upload.mode': 'chunked',
          'filevora.outcome': 'succeeded',
        });
      }
    }
    countNs = Math.min(countNs, (cpuNs() - start) / BATCH);
  }

  assert.equal(sum, CALLS);
  assert.equal(thunkCalls, 0, 'attribute thunk never runs without an SDK');
  assert.ok(
    spanNs < BOUND_NS,
    `span() averaged ${spanNs.toFixed(0)} ns per call (bound ${BOUND_NS} ns)`,
  );
  assert.ok(
    countNs < BOUND_NS,
    `metric call site averaged ${countNs.toFixed(0)} ns per call (bound ${BOUND_NS} ns)`,
  );
});
