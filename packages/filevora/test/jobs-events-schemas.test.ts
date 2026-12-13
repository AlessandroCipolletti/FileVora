/**
 * Real SDK and HTTP outputs validate against schemas/job-summary.schema.json
 * and schemas/event-log-entry.schema.json (prompt §JSON schemas). The schemas
 * use a small JSON Schema subset, checked here without a dependency.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createFilesHandler } from '../dist/http/index.js';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './usage-helpers.ts';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);
const principal = { id: 'user-schema', tenantId: 'tenant-jobs-schemas' };

interface Schema {
  type?: string | string[];
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: boolean;
  minLength?: number;
  minimum?: number;
}

function load(name: string): Schema {
  return JSON.parse(
    readFileSync(path.join(repoRoot, 'schemas', name), 'utf8'),
  ) as Schema;
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number')
    return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function check(schema: Schema, value: unknown, at = '$'): string[] {
  const errors: string[] = [];
  if (schema.type) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = typeOf(value);
    const ok =
      allowed.includes(actual) ||
      (actual === 'integer' && allowed.includes('number'));
    if (!ok) errors.push(`${at}: ${actual} not in ${allowed.join('|')}`);
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${at}: ${String(value)} not in enum`);
  }
  if (typeof value === 'string' && schema.minLength !== undefined) {
    if (value.length < schema.minLength) errors.push(`${at}: too short`);
  }
  if (typeof value === 'number' && schema.minimum !== undefined) {
    if (value < schema.minimum) errors.push(`${at}: below minimum`);
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!(key in record)) errors.push(`${at}.${key}: required`);
    }
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (key in record)
        errors.push(...check(child, record[key], `${at}.${key}`));
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!schema.properties?.[key]) errors.push(`${at}.${key}: extra`);
      }
    }
  }
  return errors;
}

test('job and event outputs validate against their published JSON schemas', async () => {
  const jobSchema = load('job-summary.schema.json');
  const eventSchema = load('event-log-entry.schema.json');
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-jobs-schemas-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    trash: { enabled: true, retentionDays: 30 },
  });
  try {
    const files = stack.files;
    const file = await uploadPng(files, principal, { preset: 'thumbnail' });
    await files.trash(file.id, { principal });
    await files.restore(file.id, { principal });

    const jobs = await files.listJobs({ principal }, {});
    assert.ok(jobs.items.length >= 1);
    for (const job of jobs.items) {
      assert.deepEqual(check(jobSchema, job), [], `listJobs ${job.id}`);
      const got = await files.getJob(job.id, { principal });
      assert.deepEqual(check(jobSchema, got), [], `getJob ${job.id}`);
    }

    const events = await files.listEvents({ principal }, { limit: 200 });
    assert.ok(events.events.length >= 3);
    for (const event of events.events) {
      assert.deepEqual(check(eventSchema, event), [], `event ${event.type}`);
    }

    const handler = createFilesHandler({
      files,
      authenticate: async () => principal,
      authorize: async () => true,
      policy: async () => ({}),
    });
    const listed = (await (
      await handler(new Request('http://localhost/jobs'))
    ).json()) as { items: unknown[] };
    for (const job of listed.items) {
      assert.deepEqual(check(jobSchema, job), []);
    }
    const page = (await (
      await handler(new Request('http://localhost/events?limit=200'))
    ).json()) as { events: unknown[] };
    for (const event of page.events) {
      assert.deepEqual(check(eventSchema, event), []);
    }
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
