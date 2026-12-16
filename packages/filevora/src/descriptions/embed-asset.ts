import type { ResolvedConfig } from '../config/load.js';
import { nowIso } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import { redactString } from '../redact.js';
import { kindFromMime } from '../server/asset-info.js';
import {
  buildCanonicalEmbeddingText,
  embedConfigFrom,
  embedDocument,
  type EmbedFile,
} from '../search/embed.js';
import {
  convertAudioToMp3,
  EMBED_FILE_LIMITS,
  embeddingFileKind,
  isEmbeddableMedia,
  prepareEmbeddingFile,
} from '../search/embed-file.js';
import { materialize, readAll } from '../storage/stage.js';
import type { StorageDriver } from '../types/index.js';

export interface EmbedAssetRow {
  id: string;
  tenant_id: string;
  original_name: string;
  original_object_key: string | null;
  bytes: number | null;
}

interface VariantRow {
  name: string;
  storage_key: string;
  mime: string;
  bytes: number | null;
  duration_ms: number | null;
}

function log(assetId: string, message: string): void {
  process.stderr.write(
    `filevora: embedding for ${assetId}: ${redactString(message)}\n`,
  );
}

/**
 * Embed the asset's file together with its description. A failed embedding never discards a
 * finished description; the asset is just not searchable yet. A file that cannot be sent is
 * logged and the description alone is embedded.
 */
export async function embedAsset(
  sql: Sql,
  storage: StorageDriver,
  config: ResolvedConfig,
  row: EmbedAssetRow,
  mime: string,
  description: {
    short: string;
    long: string;
    tags: Array<{ category: string; tag: string }>;
  },
): Promise<void> {
  try {
    const trashed = await sql.get<{ trashed_at: string | null }>(
      'SELECT trashed_at FROM files WHERE id = ?',
      [row.id],
    );
    if (trashed?.trashed_at) return;
    const canonical = buildCanonicalEmbeddingText({
      assetType: kindFromMime(mime),
      mime,
      originalName: row.original_name,
      descriptionShort: description.short,
      descriptionLong: description.long,
      tags: description.tags,
    });
    const prepared = await loadEmbeddingFile(sql, storage, config, row, mime);
    if ('reason' in prepared) {
      log(row.id, `embedding the description only (${prepared.reason}).`);
    }
    const { vector, source } = await embedDocument(
      embedConfigFrom(config),
      {
        text: canonical.text,
        title: canonical.title,
        ...('file' in prepared ? { file: prepared.file } : {}),
      },
      (message) => log(row.id, message),
    );
    const embedding = Buffer.from(
      vector.buffer,
      vector.byteOffset,
      vector.byteLength,
    );
    await sql.transaction(async () => {
      await sql.run(
        'DELETE FROM filevora_asset_embeddings WHERE asset_id = ?',
        [row.id],
      );
      await sql.run(
        `INSERT INTO filevora_asset_embeddings
         (asset_id, tenant_id, model, dimensions, embedding, source, content_hash, embedded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.id,
          row.tenant_id,
          config.search.embeddingModel,
          config.search.embeddingDimensions,
          embedding,
          source,
          canonical.contentHash,
          nowIso(),
        ],
      );
    });
  } catch (error) {
    await sql
      .run('DELETE FROM filevora_asset_embeddings WHERE asset_id = ?', [row.id])
      .catch(() => undefined);
    const detail = error instanceof Error ? error.message : 'unknown failure';
    log(row.id, `failed: ${detail}`);
  }
}

type Loaded = { file: EmbedFile; rendition: string } | { reason: string };

/** Never throws: a file that cannot be read or rendered means the description alone is embedded. */
async function loadEmbeddingFile(
  sql: Sql,
  storage: StorageDriver,
  config: ResolvedConfig,
  row: EmbedAssetRow,
  mime: string,
): Promise<Loaded> {
  const kind = embeddingFileKind(mime);
  if (!kind) return { reason: `${mime} is not embedded as a file` };
  try {
    const variants = await sql.all<VariantRow>(
      `SELECT name, storage_key, mime, bytes, duration_ms FROM variants
       WHERE file_id = ? AND status = 'ready' AND recipe_id = 'web-optimized'`,
      [row.id],
    );
    const common = {
      ffprobePath: config.processing.ffprobePath,
      ffmpegPath: config.processing.ffmpegPath,
      maxPixels: config.processing.imageMaxPixels,
    };
    if (kind === 'image') {
      const variant = variants.find((entry) => entry.name === 'optimized');
      const key = variant?.storage_key ?? row.original_object_key;
      if (!key) return { reason: 'the asset has no stored bytes' };
      if (
        !variant &&
        (row.bytes ?? 0) > EMBED_FILE_LIMITS.maxImageSourceBytes
      ) {
        return { reason: `the original image is ${row.bytes} bytes` };
      }
      const bytes = await readAll(await storage.getObject(key));
      return await prepareEmbeddingFile({
        ...common,
        bytes,
        mime: variant?.mime ?? mime,
      });
    }
    if (kind === 'video' || kind === 'audio') {
      return await loadMedia(storage, row, mime, kind, variants, common);
    }
    if (!row.original_object_key) {
      return { reason: 'the asset has no stored bytes' };
    }
    if ((row.bytes ?? 0) > EMBED_FILE_LIMITS.maxFileBytes) {
      return { reason: `the PDF is ${row.bytes} bytes` };
    }
    const bytes = await readAll(
      await storage.getObject(row.original_object_key),
    );
    return await prepareEmbeddingFile({ ...common, bytes, mime });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown failure';
    return { reason: `could not read the file: ${detail}` };
  }
}

async function loadMedia(
  storage: StorageDriver,
  row: EmbedAssetRow,
  mime: string,
  kind: 'video' | 'audio',
  variants: VariantRow[],
  common: { ffprobePath: string; ffmpegPath: string; maxPixels: number },
): Promise<Loaded> {
  const limitMs =
    (kind === 'audio'
      ? EMBED_FILE_LIMITS.audioSeconds
      : EMBED_FILE_LIMITS.videoSeconds) * 1000;
  const sameKind = variants.filter((entry) =>
    entry.mime.startsWith(`${kind}/`),
  );
  const longest = Math.max(
    0,
    ...sameKind.map((entry) => entry.duration_ms ?? 0),
  );
  if (kind === 'video' && longest > limitMs) {
    return {
      reason: `the video lasts ${Math.round(longest / 1000)} s; the limit is ${limitMs / 1000} s`,
    };
  }
  const usable = sameKind
    .filter(
      (entry) =>
        Boolean(entry.storage_key) &&
        isEmbeddableMedia(kind, entry.mime) &&
        entry.duration_ms !== null &&
        entry.duration_ms <= limitMs &&
        (entry.bytes ?? Infinity) <= EMBED_FILE_LIMITS.maxFileBytes,
    )
    .sort((left, right) => (left.bytes ?? 0) - (right.bytes ?? 0))[0];
  if (usable) {
    const bytes = await readAll(await storage.getObject(usable.storage_key));
    return await prepareEmbeddingFile({
      ...common,
      bytes,
      mime: usable.mime,
      durationMs: usable.duration_ms ?? 0,
    });
  }
  let reason = `no MP4, MOV, MP3 or WAV rendition exists and the original is ${mime}`;
  if (isEmbeddableMedia(kind, mime)) {
    if (!row.original_object_key) {
      return { reason: 'the asset has no stored bytes' };
    }
    if ((row.bytes ?? 0) <= EMBED_FILE_LIMITS.maxFileBytes) {
      const bytes = await readAll(
        await storage.getObject(row.original_object_key),
      );
      const prepared = await prepareEmbeddingFile({ ...common, bytes, mime });
      if ('file' in prepared || kind === 'video') return prepared;
      reason = prepared.reason;
    } else if (kind === 'video') {
      return { reason: `the original video is ${row.bytes} bytes` };
    } else {
      reason = `the original audio is ${row.bytes} bytes`;
    }
  } else if (kind === 'video') {
    return { reason };
  }
  return await convertAudio(storage, row, sameKind, common.ffmpegPath, reason);
}

/** Embedding-only MP3 from the optimized rendition when there is one, otherwise the original. */
async function convertAudio(
  storage: StorageDriver,
  row: EmbedAssetRow,
  audioVariants: VariantRow[],
  ffmpegPath: string,
  why: string,
): Promise<Loaded> {
  const source =
    audioVariants.find((entry) => entry.name === 'optimized')?.storage_key ??
    row.original_object_key;
  if (!source) return { reason: 'the asset has no stored bytes' };
  const local = await materialize(storage, source);
  try {
    const converted = await convertAudioToMp3({
      sourcePath: local.path,
      ffmpegPath,
    });
    return 'reason' in converted
      ? { reason: `${why}; ${converted.reason}` }
      : converted;
  } finally {
    await local.cleanup();
  }
}
