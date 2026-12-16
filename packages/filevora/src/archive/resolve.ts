import { kindFromMime } from '../server/asset-info.js';
import { HLS_MIME } from '../hls/keys.js';
import type { Sql } from '../metadata/sqlite.js';
import { NOT_TOMBSTONE_PREDICATE } from '../server/live-file.js';
import {
  buildArchiveEntryNames,
  type ArchiveFoldersMode,
  type ArchiveNamingMode,
  uniquifyArchiveNames,
} from './naming.js';
import type {
  ArchiveItem,
  ArchiveSkipped,
  ArchiveVersionInput,
  FileRecord,
} from '../types/index.js';

/** Stored in `ArchiveItem.storageKey` for in-database text bodies. */
export const ARCHIVE_TEXT_STORAGE_KEY = '';

export interface ArchiveResolvedEntry {
  item: ArchiveItem;
  mime: string;
  sha256: string | null;
  textUtf8?: string;
  createdAt: string;
}

interface VariantRow {
  name: string;
  storage_key: string;
  bytes: number;
  mime: string;
  status: string;
}

interface MintFileRow {
  id: string;
  tenant_id: string;
  owner_id: string;
  original_name: string;
  declared_mime: string;
  detected_mime: string | null;
  bytes: number;
  checksum: string | null;
  original_object_key: string | null;
  upload_state: string;
  processing_state: string;
  created_at: string;
  trashed_at?: string | null;
  text_content?: string | null;
  content_id?: string | null;
  parent_id?: string | null;
  display_name?: string | null;
}

function normalizeVersionToken(version: string): string {
  return version === 'original' ? '_original' : version;
}

export function pickArchiveVersionName(
  mime: string | null | undefined,
  spec: ArchiveVersionInput | undefined,
): string {
  const chosen = spec ?? '_original';
  if (typeof chosen === 'string') {
    return normalizeVersionToken(chosen);
  }
  const kind = kindFromMime(mime);
  const named = chosen[kind] ?? chosen.default ?? '_original';
  return normalizeVersionToken(named);
}

async function loadVariant(
  sql: Sql,
  fileId: string,
  version: string,
): Promise<VariantRow | undefined> {
  if (version === '_original' || version === 'original') return undefined;
  return sql.get<VariantRow>(
    `SELECT name, storage_key, bytes, mime, status FROM variants
     WHERE file_id = ? AND name = ? AND status = 'ready'`,
    [fileId, version],
  );
}

function skip(
  fileId: string,
  reason: string,
  errorCode?: string,
): ArchiveSkipped {
  return { fileId, reason, ...(errorCode ? { errorCode } : {}) };
}

export async function resolveArchiveEntry(
  sql: Sql,
  row: MintFileRow,
  input: {
    version?: ArchiveVersionInput;
    strictVersion?: boolean;
    entryName: string;
  },
): Promise<ArchiveResolvedEntry | ArchiveSkipped> {
  const fileId = row.id;
  if (row.upload_state !== 'verified') {
    return skip(fileId, 'upload not verified', 'FILE_NOT_FOUND');
  }
  const versionName = pickArchiveVersionName(
    row.detected_mime ?? row.declared_mime,
    input.version,
  );
  let resolvedVersion = versionName;
  let objectKey = row.original_object_key ?? '';
  let bytes = row.bytes;
  let mime = row.detected_mime ?? row.declared_mime;
  let sha256 = row.checksum;
  let textUtf8: string | undefined;

  if (versionName !== '_original') {
    const variant = await loadVariant(sql, fileId, versionName);
    if (!variant || !variant.storage_key) {
      if (input.strictVersion) {
        return skip(fileId, `version ${versionName} missing`, 'NOT_FOUND');
      }
      resolvedVersion = '_original';
    } else {
      if (variant.name === 'hls' || variant.mime === HLS_MIME) {
        return skip(fileId, 'HLS packages are excluded from archives');
      }
      objectKey = variant.storage_key;
      bytes = variant.bytes;
      mime = variant.mime;
      sha256 = null;
      resolvedVersion = variant.name;
    }
  }

  if (resolvedVersion === '_original') {
    if (!objectKey && row.text_content) {
      textUtf8 = row.text_content;
      bytes = Buffer.byteLength(textUtf8, 'utf8');
      mime = 'text/plain; charset=utf-8';
      objectKey = ARCHIVE_TEXT_STORAGE_KEY;
    } else if (!objectKey) {
      if (row.processing_state !== 'ready') {
        return skip(fileId, 'file still processing', 'NOT_FOUND');
      }
      return skip(fileId, 'no readable bytes', 'NOT_FOUND');
    }
  }

  if (bytes < 0 || !Number.isFinite(bytes)) {
    return skip(fileId, 'unknown object size', 'NOT_FOUND');
  }

  return {
    item: {
      fileId,
      version: resolvedVersion,
      storageKey: objectKey,
      bytes,
      entryName: input.entryName,
    },
    mime,
    sha256,
    textUtf8,
    createdAt: row.created_at,
  };
}

export async function loadMintFileRow(
  sql: Sql,
  tenantId: string,
  fileId: string,
): Promise<MintFileRow | undefined> {
  return sql.get<MintFileRow>(
    `SELECT id, tenant_id, owner_id, original_name, declared_mime, detected_mime,
            bytes, checksum, original_object_key, upload_state, processing_state,
            created_at, trashed_at, text_content, content_id
     FROM files
     WHERE id = ? AND tenant_id = ? AND ${NOT_TOMBSTONE_PREDICATE}`,
    [fileId, tenantId],
  );
}

export function buildEntryNamesForRows(
  rows: MintFileRow[],
  options: { naming?: ArchiveNamingMode; folders?: ArchiveFoldersMode },
): string[] {
  const inputs = rows.map((row) => ({
    fileId: row.id,
    originalFilename: row.original_name,
    mime: row.detected_mime ?? row.declared_mime,
    createdAt: row.created_at,
  }));
  return uniquifyArchiveNames(
    buildArchiveEntryNames(inputs, {
      naming: options.naming,
      folders: options.folders,
    }),
  );
}

export function archiveFilenameDefault(now = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `filevora-${y}${m}${d}.zip`;
}

export function sanitizeArchiveFilename(name: string | undefined): string {
  if (!name) return archiveFilenameDefault();
  const cleaned = name
    .replace(/[\r\n"\\]/g, '')
    .replace(/[/\\]/g, '-')
    .trim()
    .slice(0, 180);
  if (cleaned.length === 0) return archiveFilenameDefault();
  return cleaned.toLowerCase().endsWith('.zip') ? cleaned : `${cleaned}.zip`;
}

export function recordFromMintRow(row: MintFileRow): FileRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    ownerId: row.owner_id,
    originalName: row.original_name,
    parentId: row.parent_id ?? null,
    displayName: row.display_name ? row.display_name : row.id,
    declaredMime: row.declared_mime,
    detectedMime: row.detected_mime,
    bytes: row.bytes,
    checksum: row.checksum,
    uploadState: row.upload_state as FileRecord['uploadState'],
    processingState: row.processing_state as FileRecord['processingState'],
    visibility: 'private',
    metadata: {},
    attrs: {},
    tags: [],
    libraryHidden: false,
    textContent: row.text_content ?? null,
    pinned: false,
    createdAt: row.created_at,
    updatedAt: row.created_at,
    deletedAt: null,
    trashedAt: row.trashed_at ?? null,
    preset: null,
    variants: [],
  };
}
