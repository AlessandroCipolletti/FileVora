import type { Placeholder } from '../placeholders/types.js';
import type { ArchiveItem, ArchiveSkipped } from '../types/index.js';

export interface ArchiveManifestFile {
  fileId: string;
  name: string;
  version: string;
  bytes: number;
  mime: string;
  sha256?: string;
  placeholder?: Placeholder | null;
}

export interface ArchiveManifest {
  archiveId: string;
  createdAt: string;
  files: ArchiveManifestFile[];
  skipped: ArchiveSkipped[];
}

export function buildArchiveManifest(input: {
  archiveId: string;
  createdAt: string;
  entries: Array<{
    item: ArchiveItem;
    mime: string;
    sha256?: string | null;
    placeholder?: Placeholder | null;
  }>;
  skipped: ArchiveSkipped[];
}): ArchiveManifest {
  return {
    archiveId: input.archiveId,
    createdAt: input.createdAt,
    files: input.entries.map((entry) => ({
      fileId: entry.item.fileId,
      name: entry.item.entryName,
      version: entry.item.version,
      bytes: entry.item.bytes,
      mime: entry.mime,
      ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
      ...(entry.placeholder !== undefined
        ? { placeholder: entry.placeholder }
        : {}),
    })),
    skipped: input.skipped,
  };
}

export function manifestJsonBytes(manifest: ArchiveManifest): Buffer {
  return Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
}
