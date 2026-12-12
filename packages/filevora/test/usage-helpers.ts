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

/** Lightweight required-field walk against usage-report.schema.json. */
export function assertUsageReportShape(
  report: unknown,
): asserts report is UsageReport {
  assert.ok(report && typeof report === 'object');
  const value = report as Record<string, unknown>;
  for (const key of usageSchema.required) {
    assert.ok(key in value, `missing ${key}`);
  }
  assert.equal(value.schemaVersion, 1);
  assert.equal(typeof value.tenantId, 'string');
  assert.equal(typeof value.cached, 'boolean');
  assert.equal(typeof value.generatedAt, 'string');
  const quota = value.quota as Record<string, unknown>;
  assert.equal(quota.counts, 'originals');
  assert.ok(['policy', 'config', 'none'].includes(String(quota.source)));
  assert.equal(typeof quota.usedBytes, 'number');
  const storage = value.storage as Record<string, unknown>;
  for (const key of [
    'originalBytes',
    'versionBytes',
    'pendingBytes',
    'totalBytes',
  ]) {
    assert.equal(typeof storage[key], 'number');
  }
  const byType = value.byType as Record<
    string,
    { files: number; bytes: number }
  >;
  for (const type of ['image', 'video', 'audio', 'document', 'text']) {
    assert.equal(typeof byType[type]?.files, 'number');
    assert.equal(typeof byType[type]?.bytes, 'number');
  }
  const trash = value.trash as { files: number; bytes: number };
  assert.equal(typeof trash.files, 'number');
  assert.equal(typeof trash.bytes, 'number');
}

export function assertQuotaContext(error: FileSdkError): void {
  assert.equal(typeof error.context?.limitBytes, 'number');
  assert.equal(typeof error.context?.usedBytes, 'number');
  assert.equal(typeof error.context?.requestedBytes, 'number');
  assert.ok(
    error.context?.scope === 'tenant' || error.context?.scope === 'owner',
  );
}
