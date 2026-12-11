import type { Files } from 'filevora/server';
import type { Principal } from 'filevora/types';
import { SAMPLE_PNG } from './smoke.ts';

const PUBLIC_ORIGIN = 'http://files.local';

/**
 * Upload one PNG through the SDK API (no HTTP), wait until processing is terminal,
 * and fetch the original through its delivery URL. Used by recipes that do not start
 * an HTTP server.
 */
export async function directSmoke(
  files: Files,
  principal: Principal,
  timeoutMs = 60_000,
): Promise<{ fileId: string; versions: string[] }> {
  const ctx = { principal };
  const session = await files.createUploadSession(
    {
      filename: 'dot.png',
      mimeType: 'image/png',
      bytes: SAMPLE_PNG.byteLength,
    },
    ctx,
  );
  await files.writePart(session.id, 1, new Uint8Array(SAMPLE_PNG), ctx);
  const record = await files.completeUpload(session.id, {}, ctx);

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const snapshot = await files.processingSnapshot(record.id, ctx, {
      baseUrl: PUBLIC_ORIGIN,
    });
    if (snapshot.terminal) {
      if (snapshot.state !== 'ready') {
        throw new Error(`processing finished in state ${snapshot.state}`);
      }
      break;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `processing did not finish (last state ${snapshot.state})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  const delivery = await files.getDeliveryUrls(
    record.id,
    { baseUrl: PUBLIC_ORIGIN },
    ctx,
  );
  const original = delivery.versions._original;
  if (!original) throw new Error('no _original version after processing');
  const response = await fetch(original.url);
  if (!response.ok)
    throw new Error(`fetching the original returned ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength !== SAMPLE_PNG.byteLength) {
    throw new Error(
      `original has ${bytes.byteLength} bytes, expected ${SAMPLE_PNG.byteLength}`,
    );
  }
  return {
    fileId: record.id,
    versions: Object.keys(delivery.versions).sort(),
  };
}
