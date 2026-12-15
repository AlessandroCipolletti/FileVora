import assert from 'node:assert/strict';
import { FileSdkError } from '../dist/errors/error.js';
import type { Files } from '../dist/server/index.js';
import { isDeduplicatedCreateUpload } from '../dist/types/index.js';
import { samplePng } from '../dist/testing/index.js';

export const PNG = samplePng();

export function isErrorCode(code: string) {
  return (error: unknown): boolean =>
    error instanceof FileSdkError && error.code === code;
}

export async function uploadPng(
  files: Files,
  principal: { id: string; tenantId: string },
  opts: {
    filename?: string;
    preset?: string;
    onDuplicate?: 'store' | 'share' | 'return-existing';
  } = {},
) {
  const body = PNG;
  const created = await files.createUpload(
    {
      filename: opts.filename ?? 'dot.png',
      mimeType: 'image/png',
      bytes: body.byteLength,
      ...(opts.preset ? { preset: opts.preset } : {}),
      ...(opts.onDuplicate ? { onDuplicate: opts.onDuplicate } : {}),
    },
    { principal },
  );
  if (isDeduplicatedCreateUpload(created)) return created.file;
  await files.writePart(created.id, 1, body, { principal });
  return files.completeUpload(created.id, {}, { principal });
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
