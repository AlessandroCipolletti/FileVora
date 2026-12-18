import { ERROR_CODES, type ErrorCode } from '../errors/catalog.js';
import { fail, type FileSdkError } from '../errors/error.js';
import type { UploadClientOptions } from './upload-types.js';

export async function headers(
  source: UploadClientOptions['headers'],
): Promise<Record<string, string>> {
  const resolved = typeof source === 'function' ? await source() : source;
  const output: Record<string, string> = {};
  new Headers(resolved).forEach((value, key) => {
    output[key] = value;
  });
  return output;
}

export async function request(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit = {},
): Promise<Record<string, unknown>> {
  const response = await fetchRaw(doFetch, url, init);
  if (!response.ok) throw await errorFrom(response);
  if (response.status === 204) return {};
  const text = await response.text();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

export async function fetchRaw(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  try {
    return await doFetch(url, init);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError')
      throw error;
    throw fail('STORAGE_UNAVAILABLE', {
      message:
        error instanceof Error ? error.message : 'The upload request failed.',
    });
  }
}

export async function errorFrom(response: Response): Promise<FileSdkError> {
  let body: { code?: string; message?: string };
  try {
    body = (await response.json()) as { code?: string; message?: string };
  } catch {
    body = {};
  }
  const code =
    body.code && ERROR_CODES.includes(body.code as ErrorCode)
      ? (body.code as ErrorCode)
      : 'INVALID_CONFIG';
  return fail(code, { message: body.message });
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
