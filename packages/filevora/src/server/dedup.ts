/**
 * Content deduplication after upload verification (ADR 0039 step 03).
 */
import type { ResolvedConfig } from '../config/load.js';
import { fail } from '../errors/error.js';
import {
  contentObjectKey,
  createId,
  extensionForMime,
  nowIso,
} from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import { findPreset } from '../presets/catalog.js';
import type { CustomPresetMap } from '../presets/schema.js';
import { presetQueueAction } from '../presets/expand.js';
import { readAll } from '../storage/stage.js';
import type {
  DedupMode,
  DedupOutcome,
  FileOperation,
  FileRecord,
  Principal,
  StorageDriver,
  UploadPolicy,
} from '../types/index.js';
import { attachContent } from './content-ref.js';
import { storedDisplayName } from './folder-name.js';
import { resolveFileParent } from './folders.js';
import { LIVE_FILE_PREDICATE } from './live-file.js';
import type { RequestContext } from './request-context.js';

export type ResolvedDedupBehavior = Exclude<DedupMode, 'store'> | 'store';

export interface DedupDisclosure {
  deduplicated?: boolean;
  dedupOutcome?: DedupOutcome;
  duplicateOf?: string;
}

export interface DedupAfterVerifyInput {
  sql: Sql;
  storage: StorageDriver;
  config: ResolvedConfig;
  ctx: RequestContext;
  fileId: string;
  tenantId: string;
  ownerId: string;
  checksum: string;
  bytes: number;
  detectedMime: string;
  /** Staged original object to drop or promote; null for text. */
  tempObjectKey: string | null;
  onDuplicate?: DedupMode;
  isText?: boolean;
  textContent?: string;
}

interface ContentRow {
  id: string;
  tenant_id: string;
  checksum: string;
  bytes: number;
  detected_mime: string;
  storage_key: string | null;
  ref_count: number;
}

type AuthorizeFn = (input: {
  principal: Principal;
  operation: FileOperation;
  fileId: string;
}) => Promise<boolean>;

function policyDedupMode(
  value: UploadPolicy['dedup'] | undefined,
): ResolvedDedupBehavior | undefined {
  if (value === undefined) return undefined;
  if (value === 'off') return 'store';
  return value;
}

export function resolveDedupMode(
  config: ResolvedConfig,
  policy: UploadPolicy | undefined,
  onDuplicate: DedupMode | undefined,
): ResolvedDedupBehavior {
  const forced = policyDedupMode(policy?.dedup);
  const fromRequest = onDuplicate;
  const fromConfig = config.dedup.mode === 'off' ? 'store' : config.dedup.mode;
  return forced ?? fromRequest ?? fromConfig;
}

export function assertDedupAllowed(
  mode: ResolvedDedupBehavior,
  policy: UploadPolicy | undefined,
): void {
  const forbid = policy?.dedupForbid;
  if (!forbid?.length) return;
  if (forbid.includes(mode)) {
    throw fail('DEDUP_NOT_ALLOWED');
  }
}

async function lookupContent(
  sql: Sql,
  tenantId: string,
  checksum: string,
  bytes: number,
  detectedMime: string,
): Promise<ContentRow | undefined> {
  const row = await sql.get<ContentRow>(
    `SELECT id, tenant_id, checksum, bytes, detected_mime, storage_key, ref_count
     FROM filevora_contents
     WHERE tenant_id = ? AND checksum = ? AND bytes = ?`,
    [tenantId, checksum, bytes],
  );
  if (!row || row.detected_mime !== detectedMime) return undefined;
  return row;
}

async function contentReusableForScope(
  sql: Sql,
  contentId: string,
  ownerId: string,
  scope: 'owner' | 'tenant',
): Promise<boolean> {
  if (scope === 'tenant') {
    const any = await sql.get<{ id: string }>(
      `SELECT id FROM files
       WHERE content_id = ? AND deleted_at IS NULL LIMIT 1`,
      [contentId],
    );
    return Boolean(any);
  }
  const owned = await sql.get<{ id: string }>(
    `SELECT id FROM files
     WHERE content_id = ? AND owner_id = ? AND deleted_at IS NULL LIMIT 1`,
    [contentId, ownerId],
  );
  return Boolean(owned);
}

async function copyStorageObject(
  storage: StorageDriver,
  from: string,
  to: string,
  contentType: string,
): Promise<void> {
  const head = await storage.headObject(from);
  const body = await readAll(await storage.getObject(from));
  await storage.putObject({
    key: to,
    body,
    contentType: head?.contentType ?? contentType,
  });
}

async function insertContentRow(
  sql: Sql,
  input: {
    tenantId: string;
    checksum: string;
    bytes: number;
    detectedMime: string;
    storageKey: string | null;
  },
): Promise<ContentRow> {
  const id = createId('cnt');
  const now = nowIso();
  try {
    await sql.run(
      `INSERT INTO filevora_contents (
        id, tenant_id, checksum, bytes, detected_mime, storage_key,
        ref_count, purge_state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, 'active', ?, ?)`,
      [
        id,
        input.tenantId,
        input.checksum,
        input.bytes,
        input.detectedMime,
        input.storageKey,
        now,
        now,
      ],
    );
    return {
      id,
      tenant_id: input.tenantId,
      checksum: input.checksum,
      bytes: input.bytes,
      detected_mime: input.detectedMime,
      storage_key: input.storageKey,
      ref_count: 1,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/unique|duplicate|PRIMARY/i.test(message)) throw error;
    const existing = await lookupContent(
      sql,
      input.tenantId,
      input.checksum,
      input.bytes,
      input.detectedMime,
    );
    if (!existing) throw error;
    await attachContent(sql, existing.id);
    const refreshed = await sql.get<ContentRow>(
      `SELECT id, tenant_id, checksum, bytes, detected_mime, storage_key, ref_count
       FROM filevora_contents WHERE id = ?`,
      [existing.id],
    );
    if (!refreshed) throw fail('STORAGE_UNAVAILABLE');
    return { ...refreshed, ref_count: Number(refreshed.ref_count) };
  }
}

function presetNamesForFile(
  presetName: string,
  _mime: string,
  presets: CustomPresetMap,
): string[] {
  const preset = findPreset(presetName, presets);
  if (!preset) return [];
  return preset.outputs.map((output) => output.version);
}

async function readyContentVersions(
  sql: Sql,
  contentId: string,
): Promise<
  Array<{
    id: string;
    name: string;
    recipe_id: string;
    recipe_version: number;
    storage_key: string;
    mime: string;
    bytes: number;
    checksum: string;
    width: number | null;
    height: number | null;
    duration_ms: number | null;
    metadata_json: string | null;
  }>
> {
  return sql.all(
    `SELECT id, name, recipe_id, recipe_version, storage_key, mime, bytes, checksum,
            width, height, duration_ms, metadata_json
     FROM filevora_content_versions
     WHERE content_id = ? AND status = 'ready'`,
    [contentId],
  );
}

async function copyVariantsFromSibling(
  sql: Sql,
  sourceFileId: string,
  targetFileId: string,
): Promise<string[]> {
  const rows = await sql.all<{
    name: string;
    recipe_id: string;
    recipe_version: number;
    storage_key: string;
    mime: string;
    bytes: number;
    width: number | null;
    height: number | null;
    duration_ms: number | null;
    checksum: string;
    content_version_id: string | null;
  }>(
    `SELECT name, recipe_id, recipe_version, storage_key, mime, bytes, width, height,
            duration_ms, checksum, content_version_id
     FROM variants WHERE file_id = ? AND status = 'ready'`,
    [sourceFileId],
  );
  const copied: string[] = [];
  for (const row of rows) {
    await sql.run(
      `INSERT INTO variants (
        id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, width, height,
        duration_ms, checksum, status, created_at, content_version_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)`,
      [
        createId('variant'),
        targetFileId,
        row.name,
        row.recipe_id,
        row.recipe_version,
        row.storage_key,
        row.mime,
        row.bytes,
        row.width,
        row.height,
        row.duration_ms,
        row.checksum,
        nowIso(),
        row.content_version_id,
      ],
    );
    copied.push(row.name);
  }
  return copied;
}

async function copyContentVersionsToFile(
  sql: Sql,
  contentId: string,
  fileId: string,
  recipeId: string,
): Promise<string[]> {
  const versions = await readyContentVersions(sql, contentId);
  const copiedNames = new Set<string>();
  void recipeId;
  for (const version of versions) {
    const variantId = createId('variant');
    await sql.run(
      `INSERT INTO variants (
        id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, width, height,
        duration_ms, checksum, status, created_at, content_version_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)`,
      [
        variantId,
        fileId,
        version.name,
        version.recipe_id,
        version.recipe_version,
        version.storage_key,
        version.mime,
        version.bytes,
        version.width,
        version.height,
        version.duration_ms,
        version.checksum,
        nowIso(),
        version.id,
      ],
    );
    copiedNames.add(version.name);
  }
  return [...copiedNames];
}

function descriptionSettingsMatch(
  config: ResolvedConfig,
  sourceModel: string | null,
): boolean {
  if (!sourceModel) return false;
  return sourceModel === config.descriptions.model;
}

async function reuseDescription(
  sql: Sql,
  config: ResolvedConfig,
  sourceFileId: string,
  targetFileId: string,
): Promise<void> {
  if (!config.dedup.reuseDescriptions) return;
  const source = await sql.get<{
    description_long: string | null;
    description_short: string | null;
    description_status: string | null;
    description_error: string | null;
    described_at: string | null;
    description_model: string | null;
    describe_requested: number | null;
  }>(
    `SELECT description_long, description_short, description_status, description_error,
            described_at, description_model, describe_requested
     FROM files WHERE id = ?`,
    [sourceFileId],
  );
  if (!source || source.description_status !== 'done') return;
  if (!descriptionSettingsMatch(config, source.description_model)) return;
  await sql.run(
    `UPDATE files SET
      description_long = ?, description_short = ?, description_status = 'done',
      description_error = NULL, described_at = ?, description_model = ?,
      describe_requested = ?, updated_at = ?
     WHERE id = ?`,
    [
      source.description_long,
      source.description_short,
      source.described_at,
      source.description_model,
      source.describe_requested ?? 0,
      nowIso(),
      targetFileId,
    ],
  );
  const embedding = await sql.get<{
    model: string;
    dimensions: number;
    embedding: string;
  }>(
    `SELECT model, dimensions, embedding FROM filevora_asset_embeddings WHERE asset_id = ?`,
    [sourceFileId],
  );
  if (!embedding) return;
  if (
    embedding.model !== config.search.embeddingModel ||
    embedding.dimensions !== config.search.embeddingDimensions
  ) {
    return;
  }
  const tenant = await sql.get<{ tenant_id: string }>(
    `SELECT tenant_id FROM files WHERE id = ?`,
    [targetFileId],
  );
  if (!tenant) return;
  await sql.run('DELETE FROM filevora_asset_embeddings WHERE asset_id = ?', [
    targetFileId,
  ]);
  await sql.run(
    `INSERT INTO filevora_asset_embeddings (tenant_id, asset_id, model, dimensions, embedding)
     VALUES (?, ?, ?, ?, ?)`,
    [
      tenant.tenant_id,
      targetFileId,
      embedding.model,
      embedding.dimensions,
      embedding.embedding,
    ],
  );
}

async function findDescriptionSource(
  sql: Sql,
  contentId: string,
  ownerId: string,
  scope: 'owner' | 'tenant',
): Promise<string | undefined> {
  const ownerClause = scope === 'owner' ? 'AND owner_id = ?' : '';
  const params = scope === 'owner' ? [contentId, ownerId] : [contentId];
  const row = await sql.get<{ id: string }>(
    `SELECT id FROM files
     WHERE content_id = ? AND deleted_at IS NULL AND description_status = 'done'
     ${ownerClause}
     ORDER BY created_at ASC LIMIT 1`,
    params,
  );
  return row?.id;
}

function missingVersionNames(
  presetName: string,
  mime: string,
  presets: CustomPresetMap,
  existingNames: Set<string>,
): string[] {
  const names = presetNamesForFile(presetName, mime, presets);
  return names.filter((name) => !existingNames.has(name));
}

/** Synthetic succeeded job when variants were reused (`reason: deduplicated`). */
async function insertSucceededDedupJob(
  sql: Sql,
  input: {
    fileId: string;
    tenantId: string;
    requestedBy: string;
  },
): Promise<void> {
  const id = `preset_${input.fileId}`;
  const now = nowIso();
  try {
    await sql.run(
      `INSERT INTO filevora_jobs (
        id, tenant_id, file_id, type, state, attempts, max_attempts,
        queued_at, started_at, finished_at, updated_at, retry_of, requested_by, descriptor_json
      ) VALUES (?, ?, ?, 'preset', 'succeeded', 1, 1, ?, ?, ?, ?, NULL, ?, ?)`,
      [
        id,
        input.tenantId,
        input.fileId,
        now,
        now,
        now,
        now,
        input.requestedBy,
        JSON.stringify({ reason: 'deduplicated' }),
      ],
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/unique|duplicate|PRIMARY/i.test(message)) return;
    throw error;
  }
}

export async function canReadFile(
  ctx: RequestContext,
  fileId: string,
  ownerId: string,
  authorize?: AuthorizeFn,
): Promise<boolean> {
  if (ctx.principal.id === ownerId) return true;
  if (!authorize) return false;
  return authorize({
    principal: ctx.principal,
    operation: 'file.read',
    fileId,
  });
}

export function buildDedupDisclosure(input: {
  config: ResolvedConfig;
  ctx: RequestContext;
  outcome: Exclude<DedupOutcome, 'stored'>;
  existingOwnerId: string;
  existingFileId: string;
  canReadExisting: boolean;
}): DedupDisclosure {
  const sameOwner = input.ctx.principal.id === input.existingOwnerId;
  const duplicateOf =
    input.outcome === 'returned-existing' ? input.existingFileId : undefined;
  if (sameOwner) {
    return {
      deduplicated: true,
      dedupOutcome: input.outcome,
      ...(duplicateOf ? { duplicateOf } : {}),
    };
  }
  if (input.config.dedup.discloseToUploader && input.canReadExisting) {
    return {
      deduplicated: true,
      dedupOutcome: input.outcome,
      ...(duplicateOf ? { duplicateOf } : {}),
    };
  }
  return {};
}

async function findReturnableFile(
  sql: Sql,
  input: {
    tenantId: string;
    ownerId: string;
    checksum: string;
    bytes: number;
    detectedMime: string;
    excludeFileId: string;
    scope: 'owner' | 'tenant';
    ctx: RequestContext;
    authorize?: AuthorizeFn;
  },
): Promise<{ id: string; owner_id: string; canRead: boolean } | undefined> {
  const rows = await sql.all<{ id: string; owner_id: string }>(
    `SELECT id, owner_id FROM files
     WHERE tenant_id = ? AND ${LIVE_FILE_PREDICATE}
       AND upload_state = 'verified' AND checksum = ? AND bytes = ? AND detected_mime = ?
       AND id <> ?
     ORDER BY created_at ASC`,
    [
      input.tenantId,
      input.checksum,
      input.bytes,
      input.detectedMime,
      input.excludeFileId,
    ],
  );
  for (const row of rows) {
    const sameOwner = row.owner_id === input.ownerId;
    if (sameOwner) {
      return { ...row, canRead: true };
    }
    if (input.scope !== 'tenant') continue;
    const canRead = await canReadFile(
      input.ctx,
      row.id,
      row.owner_id,
      input.authorize,
    );
    if (canRead) return { ...row, canRead: true };
  }
  return undefined;
}

/** When true, completing this upload returns an existing file and needs no new quota. */
export async function willSkipQuotaForReturnExistingDedup(
  sql: Sql,
  config: ResolvedConfig,
  ctx: RequestContext,
  input: {
    fileId: string;
    tenantId: string;
    ownerId: string;
    checksum: string;
    bytes: number;
    detectedMime: string;
    onDuplicate?: DedupMode;
  },
  authorize?: AuthorizeFn,
): Promise<boolean> {
  const mode = resolveDedupMode(config, ctx.policy, input.onDuplicate);
  if (mode !== 'return-existing') return false;
  const existing = await findReturnableFile(sql, {
    tenantId: input.tenantId,
    ownerId: input.ownerId,
    checksum: input.checksum.toLowerCase(),
    bytes: input.bytes,
    detectedMime: input.detectedMime,
    excludeFileId: input.fileId,
    scope: config.dedup.scope,
    ctx,
    authorize,
  });
  return Boolean(existing);
}

export type DedupTelemetryOutcome = 'shared' | 'returned-existing' | 'instant';

export interface DedupApplyResult {
  handled: boolean;
  /** File to return when handled. */
  fileId?: string;
  disclosure?: DedupDisclosure;
  /** When true, skip enqueuePreset (caller fires events). */
  processingComplete?: boolean;
  /** When true, caller should enqueue preset for missing versions only. */
  enqueueProcessing?: boolean;
  /** Include `deduplicated: true` on upload/processing webhook payloads. */
  eventDeduplicated?: boolean;
  dedupTelemetry?: { outcome: DedupTelemetryOutcome; savedBytes: number };
}

function withDedupHit(
  result: DedupApplyResult,
  bytes: number,
  outcome: DedupTelemetryOutcome,
): DedupApplyResult {
  return {
    ...result,
    eventDeduplicated: true,
    dedupTelemetry: { outcome, savedBytes: bytes },
  };
}

export async function abandonPendingUpload(
  sql: Sql,
  storage: StorageDriver,
  fileId: string,
  tempObjectKey: string | null,
): Promise<void> {
  const now = nowIso();
  await sql.transaction(async () => {
    await sql.run(
      `UPDATE files SET upload_state = 'aborted', bytes = 0, deleted_at = ?, updated_at = ?
       WHERE id = ?`,
      [now, now, fileId],
    );
    await sql.run(
      `UPDATE upload_sessions SET status = 'aborted' WHERE file_id = ?`,
      [fileId],
    );
  });
  if (tempObjectKey) {
    await storage.deleteObject(tempObjectKey).catch(() => undefined);
  }
}

/**
 * Returns `handled: true` when dedup took over after verification.
 * When `handled: false`, the caller should run the normal store path (no content row).
 */
export async function applyDedupAfterVerify(
  input: DedupAfterVerifyInput,
  authorize?: AuthorizeFn,
): Promise<DedupApplyResult> {
  const mode = resolveDedupMode(
    input.config,
    input.ctx.policy,
    input.onDuplicate,
  );
  assertDedupAllowed(mode, input.ctx.policy);
  if (mode === 'store') return { handled: false };

  if (mode === 'return-existing') {
    const existing = await findReturnableFile(input.sql, {
      tenantId: input.tenantId,
      ownerId: input.ownerId,
      checksum: input.checksum,
      bytes: input.bytes,
      detectedMime: input.detectedMime,
      excludeFileId: input.fileId,
      scope: input.config.dedup.scope,
      ctx: input.ctx,
      authorize,
    });
    if (existing) {
      await abandonPendingUpload(
        input.sql,
        input.storage,
        input.fileId,
        input.tempObjectKey,
      );
      return withDedupHit(
        {
          handled: true,
          fileId: existing.id,
          disclosure: buildDedupDisclosure({
            config: input.config,
            ctx: input.ctx,
            outcome: 'returned-existing',
            existingOwnerId: existing.owner_id,
            existingFileId: existing.id,
            canReadExisting: existing.canRead,
          }),
          processingComplete: true,
        },
        input.bytes,
        'returned-existing',
      );
    }
  }

  const shareScope =
    mode === 'return-existing' ? 'tenant' : input.config.dedup.scope;

  const existing = await lookupContent(
    input.sql,
    input.tenantId,
    input.checksum,
    input.bytes,
    input.detectedMime,
  );
  if (!existing) {
    const identityConflict = await input.sql.get<{ id: string }>(
      `SELECT id FROM filevora_contents
       WHERE tenant_id = ? AND checksum = ? AND bytes = ?
       LIMIT 1`,
      [input.tenantId, input.checksum, input.bytes],
    );
    if (identityConflict) return { handled: false };
  }
  const reusable =
    existing &&
    (await contentReusableForScope(
      input.sql,
      existing.id,
      input.ownerId,
      shareScope,
    ));
  const attachedToExisting = Boolean(existing && reusable);
  if (existing && !reusable) {
    return { handled: false };
  }

  let content: ContentRow;
  if (attachedToExisting && existing) {
    await attachContent(input.sql, existing.id);
    if (input.tempObjectKey) {
      await input.storage
        .deleteObject(input.tempObjectKey)
        .catch(() => undefined);
    }
    const refreshed = await input.sql.get<ContentRow>(
      `SELECT id, tenant_id, checksum, bytes, detected_mime, storage_key, ref_count
       FROM filevora_contents WHERE id = ?`,
      [existing.id],
    );
    if (!refreshed) throw fail('STORAGE_UNAVAILABLE');
    content = { ...refreshed, ref_count: Number(refreshed.ref_count) };
  } else if (input.isText) {
    content = await insertContentRow(input.sql, {
      tenantId: input.tenantId,
      checksum: input.checksum,
      bytes: input.bytes,
      detectedMime: input.detectedMime,
      storageKey: null,
    });
  } else {
    content = await insertContentRow(input.sql, {
      tenantId: input.tenantId,
      checksum: input.checksum,
      bytes: input.bytes,
      detectedMime: input.detectedMime,
      storageKey: null,
    });
    if (input.tempObjectKey) {
      const targetKey = contentObjectKey(
        input.tenantId,
        content.id,
        'original',
        extensionForMime(input.detectedMime),
      );
      if (!content.storage_key) {
        await copyStorageObject(
          input.storage,
          input.tempObjectKey,
          targetKey,
          input.detectedMime,
        );
        await input.sql.run(
          `UPDATE filevora_contents SET storage_key = ?, updated_at = ? WHERE id = ?`,
          [targetKey, nowIso(), content.id],
        );
        content = { ...content, storage_key: targetKey };
      }
      await input.storage
        .deleteObject(input.tempObjectKey)
        .catch(() => undefined);
    }
  }

  const fileRow = await input.sql.get<{
    preset: string | null;
    original_name: string;
  }>(`SELECT preset, original_name FROM files WHERE id = ?`, [input.fileId]);
  const presetName = fileRow?.preset ?? input.config.defaults.preset;
  const now = nowIso();
  const originalKey =
    content.storage_key ??
    (input.isText
      ? null
      : contentObjectKey(
          input.tenantId,
          content.id,
          'original',
          extensionForMime(input.detectedMime),
        ));

  await input.sql.transaction(async () => {
    await input.sql.run(
      `UPDATE files SET content_id = ?, checksum = ?, bytes = ?, detected_mime = ?,
       original_object_key = ?, upload_state = 'verified', updated_at = ?
       WHERE id = ?`,
      [
        content.id,
        input.checksum,
        input.bytes,
        input.detectedMime,
        originalKey,
        now,
        input.fileId,
      ],
    );
    if (input.isText && input.textContent !== undefined) {
      await input.sql.run(`UPDATE files SET text_content = ? WHERE id = ?`, [
        input.textContent,
        input.fileId,
      ]);
    }
    await input.sql.run(
      `UPDATE upload_sessions SET status = 'verified' WHERE file_id = ?`,
      [input.fileId],
    );
  });

  const sibling = attachedToExisting
    ? await input.sql.get<{ id: string; owner_id: string }>(
        `SELECT id, owner_id FROM files
         WHERE content_id = ? AND id <> ? AND deleted_at IS NULL
         ORDER BY created_at ASC LIMIT 1`,
        [content.id, input.fileId],
      )
    : undefined;
  const disclosurePeer = sibling ?? {
    id: input.fileId,
    owner_id: input.ownerId,
  };
  const canReadPeer = await canReadFile(
    input.ctx,
    disclosurePeer.id,
    disclosurePeer.owner_id,
    authorize,
  );

  const copied: string[] = [];
  copied.push(
    ...(await copyContentVersionsToFile(
      input.sql,
      content.id,
      input.fileId,
      presetName,
    )),
  );
  if (attachedToExisting && sibling && copied.length === 0) {
    copied.push(
      ...(await copyVariantsFromSibling(input.sql, sibling.id, input.fileId)),
    );
  }
  const copiedSet = new Set(copied);

  const descSource = await findDescriptionSource(
    input.sql,
    content.id,
    input.ownerId,
    input.config.dedup.scope,
  );
  if (descSource) {
    await reuseDescription(input.sql, input.config, descSource, input.fileId);
  }

  const queueAction = presetQueueAction(
    presetName,
    input.detectedMime,
    input.config.presets,
  );
  const missing =
    queueAction === 'skip'
      ? []
      : missingVersionNames(
          presetName,
          input.detectedMime,
          input.config.presets,
          copiedSet,
        );
  if (missing.length === 0 && queueAction !== 'skip') {
    await input.sql.run(
      `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ?`,
      [nowIso(), input.fileId],
    );
    await insertSucceededDedupJob(input.sql, {
      fileId: input.fileId,
      tenantId: input.tenantId,
      requestedBy: input.ctx.principal.id,
    });
    const complete: DedupApplyResult = {
      handled: true,
      fileId: input.fileId,
      disclosure: attachedToExisting
        ? buildDedupDisclosure({
            config: input.config,
            ctx: input.ctx,
            outcome: 'shared',
            existingOwnerId: disclosurePeer.owner_id,
            existingFileId: disclosurePeer.id,
            canReadExisting: canReadPeer,
          })
        : {},
      processingComplete: true,
    };
    return attachedToExisting
      ? withDedupHit(complete, input.bytes, 'shared')
      : complete;
  }

  if (queueAction === 'skip') {
    await input.sql.run(
      `UPDATE files SET processing_state = 'none', updated_at = ? WHERE id = ?`,
      [nowIso(), input.fileId],
    );
  }

  const pending: DedupApplyResult = {
    handled: true,
    fileId: input.fileId,
    disclosure: attachedToExisting
      ? buildDedupDisclosure({
          config: input.config,
          ctx: input.ctx,
          outcome: 'shared',
          existingOwnerId: disclosurePeer.owner_id,
          existingFileId: disclosurePeer.id,
          canReadExisting: canReadPeer,
        })
      : {},
    enqueueProcessing: queueAction !== 'skip' && missing.length > 0,
  };
  return attachedToExisting
    ? withDedupHit(pending, input.bytes, 'shared')
    : pending;
}

export function applyDisclosure(
  record: FileRecord,
  disclosure: DedupDisclosure | undefined,
): FileRecord {
  if (!disclosure) return record;
  return {
    ...record,
    ...(disclosure.deduplicated !== undefined
      ? { deduplicated: disclosure.deduplicated }
      : {}),
    ...(disclosure.dedupOutcome
      ? { dedupOutcome: disclosure.dedupOutcome }
      : {}),
    ...(disclosure.duplicateOf ? { duplicateOf: disclosure.duplicateOf } : {}),
  };
}

export interface InstantDedupCreateInput {
  sql: Sql;
  config: ResolvedConfig;
  ctx: RequestContext;
  ownerId: string;
  checksum: string;
  bytes: number;
  declaredMime: string;
  filename: string;
  /** Request filename before sanitize. Blank stores the new asset id. */
  rawFilename: string;
  preset: string;
  visibility: string;
  metadata: Record<string, string>;
  /** Already checked when the caller resolved it. Null is the root. */
  parentId?: string | null;
  onDuplicate?: DedupMode;
  wantedDescribe: boolean;
  freshSalt: () => string;
  assertQuota: () => Promise<void>;
}

async function checksumBytesConflict(
  sql: Sql,
  tenantId: string,
  checksum: string,
  bytes: number,
): Promise<boolean> {
  const content = await sql.get<{ bytes: number }>(
    `SELECT bytes FROM filevora_contents WHERE tenant_id = ? AND checksum = ? LIMIT 1`,
    [tenantId, checksum],
  );
  if (content && content.bytes !== bytes) return true;
  const file = await sql.get<{ bytes: number }>(
    `SELECT bytes FROM files
     WHERE tenant_id = ? AND checksum = ? AND bytes <> ? AND upload_state = 'verified'
     LIMIT 1`,
    [tenantId, checksum, bytes],
  );
  return Boolean(file);
}

async function findOwnerInstantMatch(
  sql: Sql,
  input: {
    tenantId: string;
    ownerId: string;
    checksum: string;
    bytes: number;
    detectedMime: string;
  },
): Promise<
  { id: string; owner_id: string; content_id: string | null } | undefined
> {
  return sql.get<{ id: string; owner_id: string; content_id: string | null }>(
    `SELECT id, owner_id, content_id FROM files
     WHERE tenant_id = ? AND owner_id = ? AND ${LIVE_FILE_PREDICATE}
       AND upload_state = 'verified' AND checksum = ? AND bytes = ? AND detected_mime = ?
     ORDER BY created_at ASC LIMIT 1`,
    [
      input.tenantId,
      input.ownerId,
      input.checksum,
      input.bytes,
      input.detectedMime,
    ],
  );
}

async function instantShareNewFile(
  input: InstantDedupCreateInput,
  match: { id: string; owner_id: string },
): Promise<DedupApplyResult> {
  const tenantId = input.ctx.principal.tenantId;
  const checksum = input.checksum.toLowerCase();
  const existing = await lookupContent(
    input.sql,
    tenantId,
    checksum,
    input.bytes,
    input.declaredMime,
  );
  if (!existing) return { handled: false };
  const reusable = await contentReusableForScope(
    input.sql,
    existing.id,
    input.ownerId,
    input.config.dedup.scope,
  );
  if (!reusable) return { handled: false };

  const fileId = createId('file');
  const now = nowIso();
  const originalKey =
    existing.storage_key ??
    contentObjectKey(
      tenantId,
      existing.id,
      'original',
      extensionForMime(input.declaredMime),
    );
  const displayName = storedDisplayName(
    input.rawFilename,
    input.filename,
    fileId,
  );

  await input.sql.transaction(async () => {
    const parentId = await resolveFileParent(
      input.config,
      input.sql,
      tenantId,
      input.parentId,
    );
    await input.assertQuota();
    await input.sql.run(
      `INSERT INTO files (
        id, tenant_id, owner_id, original_name, display_name, parent_id, declared_mime, detected_mime, bytes, checksum,
        original_object_key, visibility, upload_state, processing_state, preset, metadata_json,
        content_id, pinned, created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified', 'none', ?, ?, ?, 0, ?, ?, NULL)`,
      [
        fileId,
        tenantId,
        input.ownerId,
        input.filename,
        displayName,
        parentId,
        input.declaredMime,
        input.declaredMime,
        input.bytes,
        checksum,
        originalKey,
        input.visibility,
        input.preset,
        JSON.stringify(input.metadata),
        existing.id,
        now,
        now,
      ],
    );
    await input.sql.run('UPDATE files SET url_salt = ? WHERE id = ?', [
      input.freshSalt(),
      fileId,
    ]);
    await attachContent(input.sql, existing.id);
  });

  const sibling = await input.sql.get<{ id: string; owner_id: string }>(
    `SELECT id, owner_id FROM files
     WHERE content_id = ? AND id <> ? AND deleted_at IS NULL
     ORDER BY created_at ASC LIMIT 1`,
    [existing.id, fileId],
  );
  const disclosurePeer = sibling ?? match;
  const canReadPeer = await canReadFile(
    input.ctx,
    disclosurePeer.id,
    disclosurePeer.owner_id,
    input.ctx.authorize as AuthorizeFn | undefined,
  );

  const copied: string[] = [];
  copied.push(
    ...(await copyContentVersionsToFile(
      input.sql,
      existing.id,
      fileId,
      input.preset,
    )),
  );
  if (sibling && copied.length === 0) {
    copied.push(
      ...(await copyVariantsFromSibling(input.sql, sibling.id, fileId)),
    );
  }
  const copiedSet = new Set(copied);

  const descSource = await findDescriptionSource(
    input.sql,
    existing.id,
    input.ownerId,
    input.config.dedup.scope,
  );
  if (descSource) {
    await reuseDescription(input.sql, input.config, descSource, fileId);
  }

  const queueAction = presetQueueAction(
    input.preset,
    input.declaredMime,
    input.config.presets,
  );
  const missing =
    queueAction === 'skip'
      ? []
      : missingVersionNames(
          input.preset,
          input.declaredMime,
          input.config.presets,
          copiedSet,
        );
  if (missing.length === 0 && queueAction !== 'skip') {
    await input.sql.run(
      `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ?`,
      [nowIso(), fileId],
    );
    await insertSucceededDedupJob(input.sql, {
      fileId,
      tenantId,
      requestedBy: input.ctx.principal.id,
    });
    return withDedupHit(
      {
        handled: true,
        fileId,
        disclosure: buildDedupDisclosure({
          config: input.config,
          ctx: input.ctx,
          outcome: 'shared',
          existingOwnerId: disclosurePeer.owner_id,
          existingFileId: disclosurePeer.id,
          canReadExisting: canReadPeer,
        }),
        processingComplete: true,
      },
      input.bytes,
      'instant',
    );
  }

  if (queueAction === 'skip') {
    await input.sql.run(
      `UPDATE files SET processing_state = 'none', updated_at = ? WHERE id = ?`,
      [nowIso(), fileId],
    );
  }

  return withDedupHit(
    {
      handled: true,
      fileId,
      disclosure: buildDedupDisclosure({
        config: input.config,
        ctx: input.ctx,
        outcome: 'shared',
        existingOwnerId: disclosurePeer.owner_id,
        existingFileId: disclosurePeer.id,
        canReadExisting: canReadPeer,
      }),
      enqueueProcessing: queueAction !== 'skip' && missing.length > 0,
    },
    input.bytes,
    'instant',
  );
}

/**
 * Owner-only instant dedup at `createUpload` when checksum and size are known upfront.
 */
export async function applyInstantDedupOnCreate(
  input: InstantDedupCreateInput,
): Promise<DedupApplyResult | null> {
  const mode = resolveDedupMode(
    input.config,
    input.ctx.policy,
    input.onDuplicate,
  );
  assertDedupAllowed(mode, input.ctx.policy);
  if (mode === 'store' || !input.config.dedup.instantUpload) return null;

  const checksum = input.checksum.toLowerCase();
  const tenantId = input.ctx.principal.tenantId;
  if (await checksumBytesConflict(input.sql, tenantId, checksum, input.bytes)) {
    throw fail('CHECKSUM_MISMATCH');
  }

  const match = await findOwnerInstantMatch(input.sql, {
    tenantId,
    ownerId: input.ownerId,
    checksum,
    bytes: input.bytes,
    detectedMime: input.declaredMime,
  });
  if (!match) return null;

  if (mode === 'return-existing') {
    return withDedupHit(
      {
        handled: true,
        fileId: match.id,
        disclosure: buildDedupDisclosure({
          config: input.config,
          ctx: input.ctx,
          outcome: 'returned-existing',
          existingOwnerId: match.owner_id,
          existingFileId: match.id,
          canReadExisting: true,
        }),
        processingComplete: true,
      },
      input.bytes,
      'returned-existing',
    );
  }

  return instantShareNewFile(input, match);
}
