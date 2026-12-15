import type { ResolvedConfig } from '../config/load.js';
import { fail } from '../errors/error.js';
import type { StorageDriver } from '../types/index.js';
import type { ArchiveRow } from './store.js';

export function preparedDownloadTtlSeconds(
  config: ResolvedConfig,
  expiresAtIso: string,
  requested?: number,
): number {
  const base = requested ?? config.archive.urlTtlSeconds;
  const ttl = Math.min(Math.max(base, 30), 86_400);
  const remainingMs = Date.parse(expiresAtIso) - Date.now();
  const remainingSec = Math.floor(remainingMs / 1000);
  if (remainingSec <= 0) return 0;
  return Math.min(ttl, remainingSec);
}

export async function signPreparedArchiveDownload(input: {
  config: ResolvedConfig;
  storage: StorageDriver;
  row: ArchiveRow;
  expiresInSeconds?: number;
}): Promise<{ url: string; expiresAt: string }> {
  if (input.row.mode !== 'prepared' || input.row.status !== 'ready') {
    throw fail('DELIVERY_NOT_FOUND', {
      message: 'Prepared archive is not ready for download.',
    });
  }
  if (!input.row.prepared_key) {
    throw fail('DELIVERY_NOT_FOUND', {
      message: 'Prepared archive object is missing.',
    });
  }
  const ttl = preparedDownloadTtlSeconds(
    input.config,
    input.row.expires_at,
    input.expiresInSeconds,
  );
  if (ttl <= 0) {
    throw fail('DELIVERY_EXPIRED', {
      message: 'Prepared archive has expired.',
    });
  }
  if (!input.storage.signDownload) {
    throw fail('STORAGE_UNAVAILABLE', {
      message: 'Object storage cannot sign download URLs.',
    });
  }
  const signed = await input.storage.signDownload({
    key: input.row.prepared_key,
    expiresInSeconds: ttl,
    fileName: input.row.filename,
    contentType: 'application/zip',
  });
  return { url: signed.url, expiresAt: signed.expiresAt };
}
