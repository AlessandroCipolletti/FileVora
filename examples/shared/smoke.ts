import { FILEVORA_BASE_PATH } from './handler.ts';

/** 1×1 PNG. The web-optimized preset encodes it to thumbnail, optimized, and hd. */
export const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

export const SMOKE_IDENTITY = {
  'x-user': 'user-smoke',
  'x-tenant': 'tenant-smoke',
};

interface Progress {
  state: string;
  terminal: boolean;
}

async function expect(
  response: Promise<Response>,
  status: number,
  label: string,
): Promise<Response> {
  const result = await response;
  if (result.status !== status) {
    throw new Error(
      `${label} returned ${result.status}: ${await result.text()}`,
    );
  }
  return result;
}

/**
 * Upload one PNG through the HTTP routes, wait for processing to finish, and read
 * the original back through its signed URL. Throws on the first mismatch.
 */
export async function smokeUpload(
  origin: string,
  headers: Record<string, string>,
  timeoutMs = 60_000,
): Promise<{ fileId: string; versions: string[] }> {
  const base = `${origin}${FILEVORA_BASE_PATH}`;
  await expect(fetch(`${base}/files`), 401, 'unauthenticated list');
  const json = { ...headers, 'content-type': 'application/json' };
  const created = await expect(
    fetch(`${base}/sessions`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({
        filename: 'dot.png',
        mimeType: 'image/png',
        bytes: SAMPLE_PNG.byteLength,
      }),
    }),
    201,
    'create session',
  );
  const session = (await created.json()) as { id: string; fileId: string };
  await expect(
    fetch(`${base}/sessions/${session.id}/parts/1`, {
      method: 'PUT',
      headers,
      body: SAMPLE_PNG,
    }),
    200,
    'write part',
  );
  await expect(
    fetch(`${base}/sessions/${session.id}/complete`, {
      method: 'POST',
      headers: json,
      body: '{}',
    }),
    200,
    'complete upload',
  );

  const deadline = Date.now() + timeoutMs;
  let progress: Progress;
  for (;;) {
    const response = await expect(
      fetch(`${base}/files/${session.fileId}/progress`, {
        headers: { ...headers, accept: 'application/json' },
      }),
      200,
      'read progress',
    );
    progress = (await response.json()) as Progress;
    if (progress.terminal) break;
    if (Date.now() > deadline) {
      throw new Error(
        `processing did not finish (last state ${progress.state})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (progress.state !== 'ready') {
    throw new Error(`processing finished in state ${progress.state}`);
  }

  const delivery = await expect(
    fetch(`${base}/files/${session.fileId}/versions`, { headers }),
    200,
    'read versions',
  );
  const { versions } = (await delivery.json()) as {
    versions: Record<string, { url: string }>;
  };
  const original = versions._original;
  if (!original) throw new Error('no _original version after processing');
  const bytes = new Uint8Array(
    await (
      await expect(fetch(original.url), 200, 'fetch original')
    ).arrayBuffer(),
  );
  if (bytes.byteLength !== SAMPLE_PNG.byteLength) {
    throw new Error(
      `original has ${bytes.byteLength} bytes, expected ${SAMPLE_PNG.byteLength}`,
    );
  }
  return { fileId: session.fileId, versions: Object.keys(versions).sort() };
}
