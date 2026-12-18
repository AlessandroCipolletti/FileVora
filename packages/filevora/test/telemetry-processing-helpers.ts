import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, beforeEach } from 'node:test';
import { SpanKind } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { telemetryFor } from '../dist/telemetry/index.js';
import { createTestFiles, type TestFiles } from '../dist/testing/index.js';
import { installContextManager, memoryTracing } from './telemetry-helpers.ts';

/**
 * Step 04: processing, storage, AI, and webhook spans (ADR 0037 D5/D10/D14).
 * An explicit in-memory tracer provider; uploads run in sync mode
 * (`createTestFiles`), so the job span is a child of the upload operation.
 * Direct helper calls run inside a parent span of their own handle, which is
 * what puts the handle in the context (`currentTelemetry()`).
 */

const tracing = memoryTracing();
let restoreContext: () => void;

const hasRedis = Boolean(process.env.REDIS_URL);
const binaryRuns = (command: string, args: string[]) => {
  const result = spawnSync(command, args, { stdio: 'ignore' });
  return result.error === undefined && result.status === 0;
};
const hasFfmpeg =
  binaryRuns('ffmpeg', ['-version']) && binaryRuns('ffprobe', ['-version']);
const SLOW = { timeout: 240_000 };

before(() => {
  restoreContext = installContextManager();
});

after(async () => {
  await tracing.shutdown();
  restoreContext();
});

beforeEach(() => tracing.reset());

const spans = () => tracing.spans();
const named = (name: string) => spans().filter((span) => span.name === name);
const idOf = (span: ReadableSpan) => span.spanContext().spanId;
const childrenOf = (parent: ReadableSpan) =>
  spans().filter((span) => span.parentSpanContext?.spanId === idOf(parent));

/** Every attribute and event value of the given spans, as one string. */
function dump(list: ReadableSpan[]): string {
  return JSON.stringify(
    list.map((span) => ({
      name: span.name,
      attributes: span.attributes,
      events: span.events.map((event) => ({
        name: event.name,
        attributes: event.attributes,
      })),
    })),
  );
}

function one(name: string): ReadableSpan {
  const found = named(name);
  assert.equal(found.length, 1, `exactly one ${name}`);
  return found[0] as ReadableSpan;
}

/** A handle for direct helper calls, with its own parent span. */
function handle(extra: { propagateWebhooks?: boolean } = {}) {
  return telemetryFor({
    env: 'test',
    telemetry: {
      enabled: true,
      recordIds: true,
      recordTenant: false,
      metricTenantAttribute: false,
      segmentSpans: false,
      propagateWebhooks: extra.propagateWebhooks ?? false,
      tracerProvider: tracing.provider,
    },
  });
}

/** Run `fn` under a `filevora.job.process` span; returns that span. */
async function underJob(
  fn: () => Promise<unknown>,
): Promise<{ job: ReadableSpan; error?: unknown }> {
  let error: unknown;
  await handle()
    .span('filevora.job.process', {}, async () => {
      try {
        await fn();
      } catch (caught) {
        error = caught;
      }
    })
    .catch(() => undefined);
  const job = named('filevora.job.process').at(-1) as ReadableSpan;
  return { job, ...(error !== undefined ? { error } : {}) };
}

async function harness(
  overrides: Parameters<typeof createTestFiles>[0] = {},
): Promise<TestFiles> {
  return createTestFiles({
    ...overrides,
    telemetry: { tracerProvider: tracing.provider, ...overrides.telemetry },
  });
}

/** Spans of the storage layer must never carry keys, buckets, or presigned URLs. */
function assertStoragePrivacy(fileIds: string[]): void {
  const storage = spans().filter((span) =>
    span.name.startsWith('filevora.storage.'),
  );
  assert.ok(storage.length > 0, 'storage spans exist');
  const text = dump(storage);
  for (const forbidden of ['filevora-test', 'X-Amz-', 'tenant-test']) {
    assert.ok(!text.includes(forbidden), `no ${forbidden} in storage spans`);
  }
  for (const id of fileIds) {
    assert.ok(!text.includes(id), 'no file id (object keys embed it)');
  }
  for (const span of storage) {
    assert.equal(span.kind, SpanKind.CLIENT);
    for (const value of Object.values(span.attributes)) {
      if (typeof value === 'string') {
        assert.ok(!value.includes('/'), `no key-like value: ${value}`);
      }
    }
  }
}

export {
  SLOW,
  assertStoragePrivacy,
  binaryRuns,
  childrenOf,
  dump,
  harness,
  hasFfmpeg,
  hasRedis,
  idOf,
  named,
  one,
  spans,
  tracing,
  underJob,
};
