import type { FileRecord } from '../types/index.js';
import type { Placeholder } from '../placeholders/types.js';
import type { RequestContext } from './request-context.js';
import type { ServiceHandle } from './service-runtime.js';
import { assertDetectedSize } from '../safety/limits.js';
import { isFileSdkError } from '../errors/error.js';
import { nowIso } from '../ids.js';
import { readAll } from '../storage/stage.js';
import { recordProgressPlaceholder } from '../queue/processing-queue.js';
import { toRecord } from '../placeholders/store.js';
import { tryInlineImagePlaceholder } from '../placeholders/step.js';

export async function acceptOriginal(
  rt: ServiceHandle,
  fileId: string,
  key: string,
  mime: string,
  bytes: number,
  body?: Uint8Array,
): Promise<boolean> {
  assertDetectedSize(
    mime,
    bytes,
    rt.config.safety.typeMaxBytes,
    rt.config.defaults.maxFileBytes,
  );
  const scanner = rt.config.safety.scanner;
  if (!scanner) return true;
  // A quarantine returns `false` instead of throwing, so the span records
  // the outcome and the code itself rather than failing.
  return rt.tel.span(
    'filevora.upload.scan',
    { 'filevora.bytes': bytes },
    async (span) => {
      try {
        const storage = await rt.driver();
        const scanBytes =
          body ??
          (storage.localPath
            ? undefined
            : await readAll(await storage.getObject(key)));
        const verdict = await scanner.scan({
          fileId,
          mime,
          ...(scanBytes ? { bytes: scanBytes } : {}),
          ...(storage.localPath && !body
            ? { path: storage.localPath(key) }
            : {}),
        });
        if (verdict === 'infected') {
          span.set({
            'filevora.outcome': 'failed',
            'filevora.error.code': 'MALWARE_DETECTED',
          });
          await rt.quarantine(fileId, key, 'MALWARE_DETECTED');
          return false;
        }
        span.set({ 'filevora.outcome': 'succeeded' });
        return true;
      } catch (error) {
        const code = isFileSdkError(error) ? error.code : 'MALWARE_SCAN_FAILED';
        const quarantined =
          code === 'MALWARE_DETECTED'
            ? 'MALWARE_DETECTED'
            : 'MALWARE_SCAN_FAILED';
        span.set({
          'filevora.outcome': 'failed',
          'filevora.error.code': quarantined,
        });
        await rt.quarantine(fileId, key, quarantined);
        return false;
      }
    },
  );
}

export async function quarantine(
  rt: ServiceHandle,
  fileId: string,
  key: string,
  code: 'MALWARE_DETECTED' | 'MALWARE_SCAN_FAILED',
): Promise<void> {
  if (key) await rt.deleteIfUnshared(key);
  await (
    await rt.db()
  ).run(
    `UPDATE files SET upload_state = 'expired', processing_state = ?, metadata_json = ?, updated_at = ? WHERE id = ?`,
    [
      code === 'MALWARE_DETECTED' ? 'quarantined' : 'failed',
      JSON.stringify({ filevoraSafetyError: code }),
      nowIso(),
      fileId,
    ],
  );
}

export async function runVerifiedUploadPlaceholder(
  rt: ServiceHandle,
  fileId: string,
  inline: {
    detectedMime: string;
    bytes: number;
    originalKey: string;
  },
): Promise<Placeholder | null | undefined> {
  if (!rt.config.placeholders.enabled) return undefined;
  const sql = await rt.db();
  const row = await sql.get<{
    id: string;
    tenant_id: string;
    detected_mime: string | null;
    original_object_key: string | null;
    content_id: string | null;
  }>(
    `SELECT id, tenant_id, detected_mime, original_object_key, content_id
       FROM files WHERE id = ?`,
    [fileId],
  );
  if (!row) return undefined;
  const placeholder = await tryInlineImagePlaceholder({
    sql,
    storage: await rt.driver(),
    config: rt.config,
    file: {
      id: row.id,
      tenant_id: row.tenant_id,
      detected_mime: inline.detectedMime,
      original_object_key: row.original_object_key ?? inline.originalKey,
      content_id: row.content_id,
    },
    bytes: inline.bytes,
  }).catch(() => null);
  if (placeholder && row.content_id) {
    void recordProgressPlaceholder(fileId, placeholder).catch(() => undefined);
  }
  return placeholder;
}

export async function readFileAfterVerifiedUpload(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
  inline?: {
    detectedMime: string;
    bytes: number;
    originalKey: string;
  },
): Promise<FileRecord> {
  const placeholder = inline
    ? await rt.runVerifiedUploadPlaceholder(fileId, inline)
    : undefined;
  const record = await rt.readFile(fileId, ctx);
  return placeholder !== undefined ? toRecord(record, placeholder) : record;
}
