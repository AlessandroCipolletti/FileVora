export type HostDialect = 'sqlite' | 'postgres' | 'mysql';

/** Indexes that depend on columns added after the base CREATE TABLE (upgrade path). */
export function postMigrateStatements(dialect: HostDialect): string[] {
  return [
    dialect === 'mysql'
      ? 'CREATE INDEX filevora_assets_description_status ON filevora_assets (description_status(32))'
      : 'CREATE INDEX IF NOT EXISTS filevora_assets_description_status ON filevora_assets (description_status)',
    dialect === 'mysql'
      ? 'CREATE INDEX filevora_assets_tenant_trashed ON filevora_assets (tenant_id, trashed_at(64))'
      : 'CREATE INDEX IF NOT EXISTS filevora_assets_tenant_trashed ON filevora_assets (tenant_id, trashed_at)',
    dialect === 'mysql'
      ? 'CREATE INDEX filevora_assets_purge_after ON filevora_assets (purge_after(64))'
      : 'CREATE INDEX IF NOT EXISTS filevora_assets_purge_after ON filevora_assets (purge_after)',
    // 1.2.0 usage aggregates (tenant / owner / mime-as-kind). See adr/0034-tenant-usage-and-quotas.md.
    dialect === 'mysql'
      ? 'CREATE INDEX filevora_assets_usage_tenant ON filevora_assets (tenant_id, deleted_at(64), upload_state(32), trashed_at(64))'
      : 'CREATE INDEX IF NOT EXISTS filevora_assets_usage_tenant ON filevora_assets (tenant_id, deleted_at, upload_state, trashed_at)',
    dialect === 'mysql'
      ? 'CREATE INDEX filevora_assets_usage_owner ON filevora_assets (tenant_id, owner_id, deleted_at(64), upload_state(32))'
      : 'CREATE INDEX IF NOT EXISTS filevora_assets_usage_owner ON filevora_assets (tenant_id, owner_id, deleted_at, upload_state)',
    dialect === 'mysql'
      ? 'CREATE INDEX filevora_assets_usage_mime ON filevora_assets (tenant_id, deleted_at(64), detected_mime(64))'
      : 'CREATE INDEX IF NOT EXISTS filevora_assets_usage_mime ON filevora_assets (tenant_id, deleted_at, detected_mime)',
    // 1.7.0 duplicate lookup (adr/0039). checksum is TEXT, so MySQL indexes the
    // 64-character SHA-256 hex. tenant_id is VARCHAR(191) and is not prefixed.
    dialect === 'mysql'
      ? 'CREATE INDEX filevora_assets_tenant_checksum ON filevora_assets (tenant_id, checksum(64))'
      : 'CREATE INDEX IF NOT EXISTS filevora_assets_tenant_checksum ON filevora_assets (tenant_id, checksum)',
    // 1.10.0 folder tree (adr/0042). parent_id is the id type (VARCHAR(64) on
    // MySQL), so it is not prefixed. tenant_id is VARCHAR(191) and is not prefixed.
    dialect === 'mysql'
      ? 'CREATE INDEX filevora_folders_tenant_parent ON filevora_folders (tenant_id, parent_id)'
      : 'CREATE INDEX IF NOT EXISTS filevora_folders_tenant_parent ON filevora_folders (tenant_id, parent_id)',
    dialect === 'mysql'
      ? 'CREATE INDEX filevora_assets_tenant_parent ON filevora_assets (tenant_id, parent_id)'
      : 'CREATE INDEX IF NOT EXISTS filevora_assets_tenant_parent ON filevora_assets (tenant_id, parent_id)',
  ];
}

/**
 * The only tables Filevora creates on a host database.
 * Upload session fields live on the asset row so no other tables are touched.
 * 1.3.0 adds filevora_jobs and filevora_events (adr/0035).
 * 1.7.0 adds filevora_contents and filevora_content_versions (adr/0039).
 * 1.8.0 adds filevora_bulk_runs and filevora_archives (adr/0040).
 * 1.9.0 adds filevora_contents.placeholder_json (adr/0041).
 * 1.10.0 adds filevora_folders and filevora_assets.parent_id / display_name (adr/0042).
 * 1.13.0 adds filevora_assets.focus_json and description_subject_json (adr/0044).
 */
export function hostStatements(dialect: HostDialect): string[] {
  const id = dialect === 'mysql' ? 'VARCHAR(64)' : 'TEXT';
  const label = dialect === 'mysql' ? 'VARCHAR(191)' : 'TEXT';
  const key = dialect === 'mysql' ? 'VARCHAR(255)' : 'TEXT';
  const blob = 'TEXT';
  const int = 'INTEGER';
  const assets = `
CREATE TABLE IF NOT EXISTS filevora_assets (
  id ${id} PRIMARY KEY,
  tenant_id ${label} NOT NULL,
  owner_id ${label} NOT NULL,
  original_name ${blob} NOT NULL,
  declared_mime ${blob} NOT NULL DEFAULT 'application/octet-stream',
  detected_mime ${blob},
  bytes ${int} NOT NULL DEFAULT 0,
  checksum ${blob},
  original_object_key ${blob},
  visibility ${blob} NOT NULL DEFAULT 'private',
  upload_state ${blob} NOT NULL,
  processing_state ${blob} NOT NULL,
  preset ${blob},
  metadata_json ${blob} NOT NULL DEFAULT '{}',
  pinned ${int} NOT NULL DEFAULT 0,
  created_at ${blob} NOT NULL DEFAULT '',
  updated_at ${blob} NOT NULL DEFAULT '',
  deleted_at ${blob},
  grace_until ${blob},
  last_touch_at ${blob},
  last_accessed_at ${blob},
  url_salt ${blob},
  session_id ${id},
  session_status ${blob},
  transport ${blob},
  part_size ${int},
  declared_bytes ${int},
  part_count ${int},
  expires_at ${blob},
  idempotency_key ${key},
  session_owner_id ${label},
  storage_upload_id ${blob},
  session_object_key ${blob},
  session_checksum ${blob},
  session_metadata_json ${blob},
  session_created_at ${blob},
  parts_json ${blob},
  description_long ${blob},
  description_short ${blob},
  description_status ${blob},
  description_error ${blob},
  described_at ${blob},
  description_model ${blob},
  describe_requested ${int} NOT NULL DEFAULT 0,
  library_hidden ${int} NOT NULL DEFAULT 0,
  text_content ${blob},
  trashed_at ${blob},
  purge_after ${blob},
  trash_reason ${blob},
  trashed_by ${label},
  content_id ${id},
  parent_id ${id},
  display_name ${blob} NOT NULL DEFAULT '',
  -- 1.13.0 smart crop manual focus (adr/0044). Nullable text. No backfill.
  focus_json ${blob},
  -- 1.13.0 subject box from a description (adr/0044). Nullable text. No backfill.
  description_subject_json ${blob}
)`.trim();
  const tags = `
CREATE TABLE IF NOT EXISTS filevora_asset_tags (
  asset_id ${id} NOT NULL,
  tag ${label} NOT NULL,
  category ${label} NOT NULL,
  origin ${label} NOT NULL DEFAULT 'manual',
  PRIMARY KEY (asset_id, category, tag)
)`.trim();
  const favorites = `
CREATE TABLE IF NOT EXISTS filevora_asset_favorites (
  tenant_id ${label} NOT NULL,
  principal_id ${label} NOT NULL,
  asset_id ${id} NOT NULL,
  created_at ${blob} NOT NULL DEFAULT '',
  PRIMARY KEY (tenant_id, principal_id, asset_id)
)`.trim();
  const versions = `
CREATE TABLE IF NOT EXISTS filevora_asset_versions (
  id ${id} PRIMARY KEY,
  file_id ${id} NOT NULL,
  name ${key} NOT NULL,
  recipe_id ${key} NOT NULL,
  recipe_version ${int} NOT NULL,
  storage_key ${blob} NOT NULL,
  mime ${blob} NOT NULL,
  bytes ${int} NOT NULL,
  width ${int},
  height ${int},
  duration_ms ${int},
  checksum ${blob} NOT NULL,
  status ${blob} NOT NULL,
  created_at ${blob} NOT NULL DEFAULT '',
  metadata_json ${blob} NULL,
  content_version_id ${id}
)`.trim();
  const vector = dialect === 'postgres' ? 'BYTEA' : 'BLOB';
  const short = dialect === 'mysql' ? 'VARCHAR(64)' : 'TEXT';
  const embeddings = `
CREATE TABLE IF NOT EXISTS filevora_asset_embeddings (
  asset_id ${id} PRIMARY KEY,
  tenant_id ${label} NOT NULL,
  model ${label} NOT NULL,
  dimensions ${int} NOT NULL,
  embedding ${vector} NOT NULL,
  source ${label} NOT NULL,
  content_hash ${short} NOT NULL,
  embedded_at ${short} NOT NULL
)`.trim();
  // 1.3.0 job history (BullMQ remains the execution engine). See adr/0035-jobs-and-event-log.md.
  const jobs = `
CREATE TABLE IF NOT EXISTS filevora_jobs (
  id ${id} PRIMARY KEY,
  tenant_id ${label} NOT NULL,
  file_id ${id} NOT NULL,
  type ${label} NOT NULL,
  state ${label} NOT NULL,
  attempts ${int} NOT NULL DEFAULT 0,
  max_attempts ${int} NOT NULL DEFAULT 1,
  error_code ${label},
  error_message ${blob},
  queued_at ${blob} NOT NULL DEFAULT '',
  started_at ${blob},
  finished_at ${blob},
  updated_at ${blob} NOT NULL DEFAULT '',
  retry_of ${id},
  requested_by ${label} NOT NULL DEFAULT 'system',
  descriptor_json ${blob} NOT NULL DEFAULT '{}'
)`.trim();
  // 1.3.0 transactional event outbox / audit trail. Cursor = (created_at, id).
  const events = `
CREATE TABLE IF NOT EXISTS filevora_events (
  id ${id} PRIMARY KEY,
  tenant_id ${label} NOT NULL,
  file_id ${id},
  type ${label} NOT NULL,
  schema_version ${int} NOT NULL DEFAULT 1,
  payload_json ${blob} NOT NULL DEFAULT '{}',
  actor ${label} NOT NULL DEFAULT 'system',
  created_at ${blob} NOT NULL DEFAULT ''
)`.trim();
  // 1.7.0 shared originals (adr/0039). Identity is (tenant_id, checksum, bytes).
  // detected_mime is stored for the lookup and is not part of the unique key.
  const contents = `
CREATE TABLE IF NOT EXISTS filevora_contents (
  id ${id} PRIMARY KEY,
  tenant_id ${label} NOT NULL,
  checksum ${blob} NOT NULL,
  bytes ${int} NOT NULL,
  detected_mime ${blob} NOT NULL,
  storage_key ${blob},
  ref_count ${int} NOT NULL DEFAULT 0,
  purge_state ${blob} NOT NULL DEFAULT 'active',
  placeholder_json ${blob},
  created_at ${blob} NOT NULL DEFAULT '',
  updated_at ${blob} NOT NULL DEFAULT ''
)`.trim();
  const contentVersions = `
CREATE TABLE IF NOT EXISTS filevora_content_versions (
  id ${id} PRIMARY KEY,
  content_id ${id} NOT NULL,
  tenant_id ${label} NOT NULL,
  name ${key} NOT NULL,
  recipe_id ${key} NOT NULL,
  recipe_version ${int} NOT NULL,
  storage_key ${blob} NOT NULL,
  mime ${blob} NOT NULL,
  bytes ${int} NOT NULL,
  checksum ${blob} NOT NULL,
  width ${int},
  height ${int},
  duration_ms ${int},
  status ${blob} NOT NULL,
  metadata_json ${blob} NULL,
  created_at ${blob} NOT NULL DEFAULT ''
)`.trim();
  // 1.8.0 bulk runs and ZIP archives (adr/0040).
  const bulkRuns = `
CREATE TABLE IF NOT EXISTS filevora_bulk_runs (
  id ${id} PRIMARY KEY,
  tenant_id ${label} NOT NULL,
  principal_id ${label} NOT NULL,
  operation ${label} NOT NULL,
  mode ${label} NOT NULL,
  state ${label} NOT NULL,
  selection_json ${blob} NOT NULL DEFAULT '{}',
  params_json ${blob} NOT NULL DEFAULT '{}',
  report_json ${blob},
  job_id ${id},
  idempotency_key ${label},
  created_at ${blob} NOT NULL DEFAULT '',
  updated_at ${blob} NOT NULL DEFAULT '',
  finished_at ${blob}
)`.trim();
  const archives = `
CREATE TABLE IF NOT EXISTS filevora_archives (
  id ${id} PRIMARY KEY,
  tenant_id ${label} NOT NULL,
  principal_id ${label} NOT NULL,
  status ${label} NOT NULL,
  mode ${label} NOT NULL,
  items_json ${blob} NOT NULL DEFAULT '[]',
  skipped_json ${blob} NOT NULL DEFAULT '[]',
  total_bytes ${int} NOT NULL DEFAULT 0,
  filename ${blob} NOT NULL DEFAULT 'archive.zip',
  manifest_included ${int} NOT NULL DEFAULT 0,
  prepared_key ${blob},
  expires_at ${blob} NOT NULL DEFAULT '',
  created_at ${blob} NOT NULL DEFAULT '',
  updated_at ${blob} NOT NULL DEFAULT ''
)`.trim();
  // 1.10.0 folder tree (adr/0042). No foreign keys. name is VARCHAR(255) on
  // MySQL (the key width) and TEXT elsewhere; the service still rejects
  // names longer than 255. Sibling uniqueness is a lock, not a UNIQUE,
  // because null parent_id is distinct in Postgres.
  const folders = `
CREATE TABLE IF NOT EXISTS filevora_folders (
  id ${id} PRIMARY KEY,
  tenant_id ${label} NOT NULL,
  parent_id ${id},
  name ${key} NOT NULL,
  created_at ${blob} NOT NULL DEFAULT '',
  updated_at ${blob} NOT NULL DEFAULT '',
  trashed_at ${blob}
)`.trim();
  const table = (statement: string) =>
    dialect === 'mysql'
      ? statement.replace(/DEFAULT '([^']*)'/g, "DEFAULT ('$1')")
      : statement;
  const index = (statement: string) =>
    dialect === 'mysql'
      ? statement.replace(/ INDEX IF NOT EXISTS /g, ' INDEX ')
      : statement;
  return [
    table(assets),
    table(versions),
    table(tags),
    table(favorites),
    table(embeddings),
    table(jobs),
    table(events),
    table(contents),
    table(contentVersions),
    table(bulkRuns),
    table(archives),
    table(folders),
    index(
      dialect === 'mysql'
        ? 'CREATE INDEX filevora_assets_tenant_created ON filevora_assets (tenant_id, created_at(64), id)'
        : 'CREATE INDEX IF NOT EXISTS filevora_assets_tenant_created ON filevora_assets (tenant_id, created_at, id)',
    ),
    index(
      'CREATE UNIQUE INDEX IF NOT EXISTS filevora_assets_session ON filevora_assets (session_id)',
    ),
    index(
      'CREATE UNIQUE INDEX IF NOT EXISTS filevora_assets_idem ON filevora_assets (tenant_id, idempotency_key)',
    ),
    index(
      'CREATE UNIQUE INDEX IF NOT EXISTS filevora_asset_versions_recipe ON filevora_asset_versions (file_id, name, recipe_id, recipe_version)',
    ),
    index(
      'CREATE INDEX IF NOT EXISTS filevora_asset_tags_tag ON filevora_asset_tags (tag)',
    ),
    index(
      dialect === 'mysql'
        ? 'CREATE INDEX filevora_assets_tenant_updated ON filevora_assets (tenant_id, updated_at(64), id)'
        : 'CREATE INDEX IF NOT EXISTS filevora_assets_tenant_updated ON filevora_assets (tenant_id, updated_at, id)',
    ),
    index(
      'CREATE INDEX IF NOT EXISTS filevora_assets_tenant_bytes ON filevora_assets (tenant_id, bytes)',
    ),
    index(
      dialect === 'mysql'
        ? 'CREATE INDEX filevora_assets_tenant_name ON filevora_assets (tenant_id, original_name(191))'
        : 'CREATE INDEX IF NOT EXISTS filevora_assets_tenant_name ON filevora_assets (tenant_id, original_name)',
    ),
    index(
      dialect === 'mysql'
        ? 'CREATE INDEX filevora_assets_processing ON filevora_assets (tenant_id, processing_state(32))'
        : 'CREATE INDEX IF NOT EXISTS filevora_assets_processing ON filevora_assets (tenant_id, processing_state)',
    ),
    index(
      dialect === 'mysql'
        ? 'CREATE INDEX filevora_assets_mime ON filevora_assets (tenant_id, detected_mime(64))'
        : 'CREATE INDEX IF NOT EXISTS filevora_assets_mime ON filevora_assets (tenant_id, detected_mime)',
    ),
    index(
      dialect === 'mysql'
        ? 'CREATE INDEX filevora_assets_visibility ON filevora_assets (tenant_id, visibility(16))'
        : 'CREATE INDEX IF NOT EXISTS filevora_assets_visibility ON filevora_assets (tenant_id, visibility)',
    ),
    index(
      'CREATE INDEX IF NOT EXISTS filevora_asset_tags_category ON filevora_asset_tags (category, tag)',
    ),
    index(
      'CREATE INDEX IF NOT EXISTS filevora_asset_embeddings_scope ON filevora_asset_embeddings (tenant_id, model, dimensions, asset_id)',
    ),
    index(
      dialect === 'mysql'
        ? 'CREATE INDEX filevora_asset_versions_file ON filevora_asset_versions (file_id, status(32))'
        : 'CREATE INDEX IF NOT EXISTS filevora_asset_versions_file ON filevora_asset_versions (file_id, status)',
    ),
    index(
      dialect === 'mysql'
        ? 'CREATE INDEX filevora_jobs_tenant_state ON filevora_jobs (tenant_id, state(32), queued_at(64))'
        : 'CREATE INDEX IF NOT EXISTS filevora_jobs_tenant_state ON filevora_jobs (tenant_id, state, queued_at)',
    ),
    index(
      'CREATE INDEX IF NOT EXISTS filevora_jobs_tenant_file ON filevora_jobs (tenant_id, file_id)',
    ),
    index(
      dialect === 'mysql'
        ? 'CREATE INDEX filevora_jobs_state_updated ON filevora_jobs (state(32), updated_at(64))'
        : 'CREATE INDEX IF NOT EXISTS filevora_jobs_state_updated ON filevora_jobs (state, updated_at)',
    ),
    index(
      dialect === 'mysql'
        ? 'CREATE INDEX filevora_events_tenant_created ON filevora_events (tenant_id, created_at(64), id)'
        : 'CREATE INDEX IF NOT EXISTS filevora_events_tenant_created ON filevora_events (tenant_id, created_at, id)',
    ),
    index(
      dialect === 'mysql'
        ? 'CREATE INDEX filevora_events_tenant_file ON filevora_events (tenant_id, file_id, created_at(64))'
        : 'CREATE INDEX IF NOT EXISTS filevora_events_tenant_file ON filevora_events (tenant_id, file_id, created_at)',
    ),
    index(
      dialect === 'mysql'
        ? 'CREATE INDEX filevora_events_tenant_type ON filevora_events (tenant_id, type(64), created_at(64))'
        : 'CREATE INDEX IF NOT EXISTS filevora_events_tenant_type ON filevora_events (tenant_id, type, created_at)',
    ),
    index(
      dialect === 'mysql'
        ? 'CREATE UNIQUE INDEX filevora_contents_identity ON filevora_contents (tenant_id, checksum(64), bytes)'
        : 'CREATE UNIQUE INDEX IF NOT EXISTS filevora_contents_identity ON filevora_contents (tenant_id, checksum, bytes)',
    ),
    index(
      'CREATE UNIQUE INDEX IF NOT EXISTS filevora_content_versions_recipe ON filevora_content_versions (content_id, name, recipe_id, recipe_version)',
    ),
    index(
      dialect === 'mysql'
        ? 'CREATE UNIQUE INDEX filevora_bulk_runs_idem ON filevora_bulk_runs (tenant_id, idempotency_key)'
        : 'CREATE UNIQUE INDEX IF NOT EXISTS filevora_bulk_runs_idem ON filevora_bulk_runs (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL',
    ),
    index(
      dialect === 'mysql'
        ? 'CREATE INDEX filevora_archives_tenant_status ON filevora_archives (tenant_id, status(32), expires_at(64))'
        : 'CREATE INDEX IF NOT EXISTS filevora_archives_tenant_status ON filevora_archives (tenant_id, status, expires_at)',
    ),
  ];
}
