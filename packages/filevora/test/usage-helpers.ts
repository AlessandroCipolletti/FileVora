import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileSdkError } from '../dist/errors/error.js';
import type { Files } from '../dist/server/index.js';
import type { UsageReport } from '../dist/types/index.js';
import { samplePng } from '../dist/testing/index.js';

export const PNG = samplePng();

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);

const usageSchema = JSON.parse(
  readFileSync(path.join(repoRoot, 'schemas/usage-report.schema.json'), 'utf8'),
) as {
  required: string[];
  properties: Record<string, unknown>;
};

export function isErrorCode(code: string) {
  return (error: unknown): boolean =>
    error instanceof FileSdkError && error.code === code;
}

export async function expectRejectsCode(
  promise: Promise<unknown>,
  code: string,
): Promise<FileSdkError> {
  try {
    await promise;
    assert.fail(`expected ${code}`);
  } catch (error) {
    assert.ok(
      error instanceof FileSdkError,
      `expected FileSdkError, got ${String(error)}`,
    );
    assert.equal(error.code, code);
    return error;
  }
}

export async function uploadPng(
  files: Files,
  principal: { id: string; tenantId: string },
  opts: {
    filename?: string;
    preset?: string;
    policy?: {
      tenantQuotaBytes?: number | null;
      ownerQuotaBytes?: number | null;
    };
  } = {},
) {
  const body = PNG;
  const session = await files.createUpload(
    {
      filename: opts.filename ?? 'dot.png',
      mimeType: 'image/png',
      bytes: body.byteLength,
      ...(opts.preset ? { preset: opts.preset } : {}),
    },
    {
      principal,
      ...(opts.policy ? { policy: opts.policy } : {}),
    },
  );
  await files.writePart(session.id, 1, body, { principal });
  return files.completeUpload(session.id, {}, { principal });
}

type JsonSchema = {
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean;
  oneOf?: JsonSchema[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  format?: string;
};

function matchesType(value: unknown, type: string): boolean {
  if (type === 'null') return value === null;
  if (type === 'integer')
    return typeof value === 'number' && Number.isInteger(value);
  if (type === 'number')
    return typeof value === 'number' && Number.isFinite(value);
  if (type === 'string') return typeof value === 'string';
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'object')
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  if (type === 'array') return Array.isArray(value);
  return false;
}

function assertJsonSchema(
  value: unknown,
  schema: JsonSchema,
  at: string,
): void {
  if (schema.oneOf) {
    const failures: string[] = [];
    for (const branch of schema.oneOf) {
      try {
        assertJsonSchema(value, branch, at);
        return;
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    assert.fail(`${at} matched no schema branch: ${failures.join(' | ')}`);
  }
  if ('const' in schema) assert.equal(value, schema.const, at);
  if (schema.enum) assert.ok(schema.enum.includes(value), `${at} enum`);
  const types = schema.type
    ? Array.isArray(schema.type)
      ? schema.type
      : [schema.type]
    : [];
  if (types.length > 0) {
    assert.ok(
      types.some((type) => matchesType(value, type)),
      `${at} expected ${types.join('|')}`,
    );
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number')
      assert.ok(value >= schema.minimum, at);
    if (typeof schema.maximum === 'number')
      assert.ok(value <= schema.maximum, at);
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number')
      assert.ok(value.length >= schema.minLength, at);
    if (schema.format === 'date-time')
      assert.ok(!Number.isNaN(Date.parse(value)), at);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  for (const key of schema.required ?? []) {
    assert.ok(Object.hasOwn(record, key), `${at}.${key} required`);
  }
  if (schema.additionalProperties === false && schema.properties) {
    for (const key of Object.keys(record)) {
      assert.ok(schema.properties[key], `${at}.${key} is not in the schema`);
    }
  }
  for (const [key, property] of Object.entries(schema.properties ?? {})) {
    if (Object.hasOwn(record, key))
      assertJsonSchema(record[key], property, `${at}.${key}`);
  }
}

/** Validate a UsageReport against schemas/usage-report.schema.json. */
export function assertUsageReportShape(
  report: unknown,
): asserts report is UsageReport {
  assertJsonSchema(report, usageSchema as JsonSchema, 'UsageReport');
}

export function assertQuotaContext(error: FileSdkError): void {
  assert.equal(typeof error.context?.limitBytes, 'number');
  assert.equal(typeof error.context?.usedBytes, 'number');
  assert.equal(typeof error.context?.requestedBytes, 'number');
  assert.ok(
    error.context?.scope === 'tenant' || error.context?.scope === 'owner',
  );
}
