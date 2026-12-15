/**
 * E2E: upload image (and video when ffmpeg is present), list files, read placeholders.
 */
import { spawnSync } from 'node:child_process';
import {
  createTestFiles,
  sampleMp4,
  samplePng,
  uploadBytes,
} from 'filevora/testing';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

const harness = await createTestFiles();
const files = harness.files;
const ctx = { principal: harness.principal };

try {
  const image = await uploadBytes(
    harness,
    samplePng(),
    'recipe-dot.png',
    'image/png',
  );
  let videoId: string | null = null;
  if (hasFfmpeg) {
    const video = await uploadBytes(
      harness,
      await sampleMp4(),
      'recipe-clip.mp4',
      'video/mp4',
    );
    videoId = video.id;
  }
  const listed = await files.list({}, ctx);
  const byId = new Map(listed.items.map((row) => [row.id, row]));
  const imageRow = byId.get(image.id);
  if (!imageRow?.placeholder?.thumbhash) {
    throw new Error('list response missing image placeholder.thumbhash');
  }
  if (videoId) {
    const videoRow = byId.get(videoId);
    if (!videoRow?.placeholder?.thumbhash) {
      throw new Error('list response missing video placeholder.thumbhash');
    }
  }
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      recipe: 'placeholders-e2e',
      image: image.id,
      video: videoId,
      placeholders: listed.items
        .filter((row) => row.placeholder)
        .map((row) => ({
          id: row.id,
          width: row.placeholder?.width,
          dominantColor: row.placeholder?.dominantColor ?? null,
        })),
    })}\n`,
  );
} finally {
  await harness.close();
}
