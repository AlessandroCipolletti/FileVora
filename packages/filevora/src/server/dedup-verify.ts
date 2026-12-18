import { fail } from '../errors/error.js';
import { contentObjectKey, extensionForMime, nowIso } from '../ids.js';
import { presetQueueAction } from '../presets/expand.js';
import { attachContent } from './content-ref.js';
import {
  type AuthorizeFn,
  type ContentRow,
  type DedupAfterVerifyInput,
  type DedupApplyResult,
  abandonPendingUpload,
  assertDedupAllowed,
  buildDedupDisclosure,
  canReadFile,
  contentReusableForScope,
  copyContentVersionsToFile,
  copyStorageObject,
  copyVariantsFromSibling,
  findDescriptionSource,
  findReturnableFile,
  insertContentRow,
  insertSucceededDedupJob,
  lookupContent,
  missingVersionNames,
  reuseDescription,
  withDedupHit,
  resolveDedupMode,
} from './dedup.js';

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
