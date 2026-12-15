import { Readable } from 'node:stream';
import type { StorageDriver } from '../types/index.js';
import { buildArchiveManifest, manifestJsonBytes } from './manifest.js';
import {
  parseArchiveItems,
  parseArchiveSkipped,
  type ArchiveRow,
} from './store.js';
import { zipEntriesFromArchiveItems } from './zip-entries.js';
import { createZipStream, type ZipStreamHandle } from './zip-writer.js';

export function buildPreparedArchiveZip(input: {
  storage: StorageDriver;
  row: ArchiveRow;
}): ZipStreamHandle {
  const items = parseArchiveItems(input.row.items_json);
  const skipped = parseArchiveSkipped(input.row.skipped_json);
  const entries = zipEntriesFromArchiveItems(input.storage, items);
  if (input.row.manifest_included !== 0) {
    const manifest = buildArchiveManifest({
      archiveId: input.row.id,
      createdAt: input.row.created_at,
      entries: items.map((item) => ({
        item,
        mime: 'application/octet-stream',
        sha256: null,
      })),
      skipped,
    });
    const bytes = manifestJsonBytes(manifest);
    entries.push({
      name: 'manifest.json',
      size: bytes.length,
      source: () => Readable.from(bytes),
    });
  }
  return createZipStream(entries);
}
