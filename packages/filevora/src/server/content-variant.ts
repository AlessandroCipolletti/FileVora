/**
 * Content-aware variant keys and rows (ADR 0039 step 03).
 */
import {
  assetObjectKey,
  contentObjectKey,
  createId,
  nowIso,
  sha256,
} from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import { putReplacingSharedKey } from './content-ref.js';
import type { StorageDriver } from '../types/index.js';

export interface ContentAwareFile {
  id: string;
  tenant_id: string;
  content_id?: string | null;
}

export function variantObjectKey(
  file: ContentAwareFile,
  name: string,
  ext: string,
): string {
  if (file.content_id) {
    return contentObjectKey(file.tenant_id, file.content_id, name, ext);
  }
  return assetObjectKey(file.tenant_id, file.id, name, ext);
}

export async function upsertContentVersion(
  sql: Sql,
  input: {
    contentId: string;
    tenantId: string;
    name: string;
    recipeId: string;
    recipeVersion: number;
    storageKey: string;
    mime: string;
    bytes: number;
    checksum: string;
    width?: number | null;
    height?: number | null;
    durationMs?: number | null;
    metadataJson?: string | null;
  },
): Promise<string> {
  const existing = await sql.get<{ id: string; storage_key: string }>(
    `SELECT id, storage_key FROM filevora_content_versions
     WHERE content_id = ? AND name = ? AND recipe_id = ? AND recipe_version = ?`,
    [input.contentId, input.name, input.recipeId, input.recipeVersion],
  );
  if (existing) return existing.id;
  const id = createId('cver');
  const now = nowIso();
  try {
    await sql.run(
      `INSERT INTO filevora_content_versions (
        id, content_id, tenant_id, name, recipe_id, recipe_version, storage_key,
        mime, bytes, checksum, width, height, duration_ms, status, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)`,
      [
        id,
        input.contentId,
        input.tenantId,
        input.name,
        input.recipeId,
        input.recipeVersion,
        input.storageKey,
        input.mime,
        input.bytes,
        input.checksum,
        input.width ?? null,
        input.height ?? null,
        input.durationMs ?? null,
        input.metadataJson ?? null,
        now,
      ],
    );
    return id;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/unique|duplicate|PRIMARY/i.test(message)) throw error;
    const row = await sql.get<{ id: string }>(
      `SELECT id FROM filevora_content_versions
       WHERE content_id = ? AND name = ? AND recipe_id = ? AND recipe_version = ?`,
      [input.contentId, input.name, input.recipeId, input.recipeVersion],
    );
    if (row) return row.id;
    throw error;
  }
}

export async function writeContentAwareVariant(
  sql: Sql,
  storage: StorageDriver,
  input: {
    file: ContentAwareFile;
    presetName: string;
    version: string;
    body: Buffer;
    mime: string;
    extension: string;
    width?: number;
    height?: number;
    durationMs?: number;
    metadataJson?: string | null;
  },
): Promise<string> {
  const targetKey = variantObjectKey(
    input.file,
    input.version,
    input.extension,
  );
  const key = await putReplacingSharedKey(sql, storage, {
    tenantId: input.file.tenant_id,
    fileId: input.file.id,
    key: targetKey,
    body: input.body,
    contentType: input.mime,
    extension: input.extension,
  });
  const checksum = sha256(input.body);
  let contentVersionId: string | null = null;
  if (input.file.content_id) {
    contentVersionId = await upsertContentVersion(sql, {
      contentId: input.file.content_id,
      tenantId: input.file.tenant_id,
      name: input.version,
      recipeId: input.presetName,
      recipeVersion: 1,
      storageKey: key,
      mime: input.mime,
      bytes: input.body.byteLength,
      checksum,
      width: input.width ?? null,
      height: input.height ?? null,
      durationMs: input.durationMs ?? null,
      metadataJson: input.metadataJson ?? null,
    });
  }
  await sql.run(
    `INSERT INTO variants (
      id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, width, height,
      duration_ms, checksum, status, created_at, content_version_id
    ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)`,
    [
      createId('variant'),
      input.file.id,
      input.version,
      input.presetName,
      key,
      input.mime,
      input.body.byteLength,
      input.width ?? null,
      input.height ?? null,
      input.durationMs ?? null,
      checksum,
      nowIso(),
      contentVersionId,
    ],
  );
  return key;
}
