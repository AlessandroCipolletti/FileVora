import {
  hostStatements,
  postMigrateStatements,
  type HostDialect,
} from './host-schema.js';
import type { Sql } from './sqlite.js';

/**
 * Convert 1.0 retention grace rows into trash.
 * Grace = deleted_at + grace_until with object bytes still present.
 * Idempotent: cleared deleted_at / already-trashed rows do not match again.
 */
const GRACE_TO_TRASH = `
UPDATE filevora_assets
SET
  trashed_at = deleted_at,
  purge_after = grace_until,
  trash_reason = 'retention',
  deleted_at = NULL
WHERE deleted_at IS NOT NULL
  AND grace_until IS NOT NULL
  AND original_object_key IS NOT NULL
  AND trashed_at IS NULL
`.trim();

/**
 * 1.10.0 folders (adr/0042). Empty display names become the asset id.
 * Does not copy original_name. Does not set parent_id on existing rows.
 */
const BACKFILL_DISPLAY_NAME = `
UPDATE filevora_assets
SET display_name = id
WHERE display_name IS NULL OR display_name = ''
`.trim();

/**
 * Create Filevora host tables (assets, versions, tags, favorites, embeddings,
 * jobs, events, contents, content versions, bulk runs, archives, folders).
 * Additive and idempotent. Does not touch host-owned tables, backfill content
 * rows, or move objects. Display-name backfill writes the asset id only.
 */
export async function migrate(
  db: Sql,
  dialect: HostDialect = 'sqlite',
): Promise<void> {
  for (const statement of [
    ...hostStatements(dialect),
    'ALTER TABLE filevora_assets ADD COLUMN last_accessed_at TEXT',
    'ALTER TABLE filevora_assets ADD COLUMN url_salt TEXT',
    'ALTER TABLE filevora_assets ADD COLUMN description_long TEXT',
    'ALTER TABLE filevora_assets ADD COLUMN description_short TEXT',
    'ALTER TABLE filevora_assets ADD COLUMN description_status TEXT',
    'ALTER TABLE filevora_assets ADD COLUMN description_error TEXT',
    'ALTER TABLE filevora_assets ADD COLUMN described_at TEXT',
    'ALTER TABLE filevora_assets ADD COLUMN description_model TEXT',
    'ALTER TABLE filevora_assets ADD COLUMN describe_requested INTEGER DEFAULT 0',
    'ALTER TABLE filevora_assets ADD COLUMN library_hidden INTEGER DEFAULT 0',
    'ALTER TABLE filevora_assets ADD COLUMN text_content TEXT',
    'ALTER TABLE filevora_assets ADD COLUMN trashed_at TEXT',
    'ALTER TABLE filevora_assets ADD COLUMN purge_after TEXT',
    'ALTER TABLE filevora_assets ADD COLUMN trash_reason TEXT',
    dialect === 'mysql'
      ? 'ALTER TABLE filevora_assets ADD COLUMN trashed_by VARCHAR(191)'
      : 'ALTER TABLE filevora_assets ADD COLUMN trashed_by TEXT',
    dialect === 'mysql'
      ? "ALTER TABLE filevora_asset_tags ADD COLUMN origin VARCHAR(32) NOT NULL DEFAULT 'manual'"
      : "ALTER TABLE filevora_asset_tags ADD COLUMN origin TEXT DEFAULT 'manual'",
    // 1.4.0 (experimental HLS): per-version JSON details, e.g. `{ "hls": {...} }`.
    'ALTER TABLE filevora_asset_versions ADD COLUMN metadata_json TEXT',
    // 1.7.0 content dedup (adr/0039). Nullable links; existing rows stay null.
    dialect === 'mysql'
      ? 'ALTER TABLE filevora_assets ADD COLUMN content_id VARCHAR(64)'
      : 'ALTER TABLE filevora_assets ADD COLUMN content_id TEXT',
    dialect === 'mysql'
      ? 'ALTER TABLE filevora_asset_versions ADD COLUMN content_version_id VARCHAR(64)'
      : 'ALTER TABLE filevora_asset_versions ADD COLUMN content_version_id TEXT',
    // 1.9.0 image/video placeholders (adr/0041).
    'ALTER TABLE filevora_contents ADD COLUMN placeholder_json TEXT',
    // 1.10.0 folders (adr/0042). Nullable parent. display_name defaults to
    // empty, then the update below sets it to the asset id. MySQL TEXT
    // defaults must be expressions (8.0.13+).
    dialect === 'mysql'
      ? 'ALTER TABLE filevora_assets ADD COLUMN parent_id VARCHAR(64)'
      : 'ALTER TABLE filevora_assets ADD COLUMN parent_id TEXT',
    dialect === 'mysql'
      ? "ALTER TABLE filevora_assets ADD COLUMN display_name TEXT NOT NULL DEFAULT ('')"
      : "ALTER TABLE filevora_assets ADD COLUMN display_name TEXT NOT NULL DEFAULT ''",
    // 1.13.0 smart crop manual focus (adr/0044). Nullable text. No backfill.
    'ALTER TABLE filevora_assets ADD COLUMN focus_json TEXT',
    // 1.13.0 subject box parsed from a description (adr/0044). Nullable. No backfill.
    'ALTER TABLE filevora_assets ADD COLUMN description_subject_json TEXT',
    BACKFILL_DISPLAY_NAME,
    ...postMigrateStatements(dialect),
    GRACE_TO_TRASH,
  ]) {
    try {
      await db.exec(statement);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/duplicate|already exists/i.test(message)) continue;
      throw error;
    }
  }
}
