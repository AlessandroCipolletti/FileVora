/**
 * E2E: enable smart crop, upload a 4:3, a 3:4, and a 16:9 image, once per ratio set.
 * The PNGs are written here so the recipe does not import sharp from outside the package.
 */
import { crc32, deflateSync } from 'node:zlib';
import { createTestFiles, uploadBytes } from 'filevora/testing';

const sources = [
  { name: '4:3', width: 800, height: 600 },
  { name: '3:4', width: 600, height: 800 },
  { name: '16:9', width: 960, height: 540 },
] as const;

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

function png(width: number, height: number): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const cx = Math.round(width * 0.72);
  const cy = Math.round(height * 0.38);
  const radius = Math.round(Math.min(width, height) * 0.18);
  const radiusSq = radius * radius;
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    const dy = y - cy;
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const spot = dx * dx + dy * dy <= radiusSq;
      const pixel = row + 1 + x * 3;
      raw[pixel] = spot ? 0xf4 : 0x1c;
      raw[pixel + 1] = spot ? 0xd3 : 0x24;
      raw[pixel + 2] = spot ? 0x5e : 0x30;
    }
  }
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', deflateSync(raw)),
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

const sets: Array<{
  ratioSet: '16:9' | '4:3';
  images: Array<{
    source: string;
    ratio: string;
    box: { x: number; y: number; width: number; height: number };
  }>;
}> = [];
for (const ratioSet of ['16:9', '4:3'] as const) {
  const harness = await createTestFiles({
    smartCrop: { enabled: true, ratioSet },
  });
  const ctx = { principal: harness.principal };
  try {
    const images: (typeof sets)[number]['images'] = [];
    for (const source of sources) {
      const uploaded = await uploadBytes(
        harness,
        await png(source.width, source.height),
        `smart-${source.name.replace(':', 'x')}.png`,
        'image/png',
      );
      const record = await harness.files.get(uploaded.id, ctx);
      const version = record.info?.versions['hd-smart'];
      if (!version?.crop) {
        const names = Object.keys(record.info?.versions ?? {}).join(', ');
        throw new Error(
          `${ratioSet} ${source.name} is missing hd-smart crop (versions: ${names || 'none'})`,
        );
      }
      const row = {
        source: source.name,
        ratio: version.crop.ratio,
        box: version.crop.box,
      };
      process.stdout.write(
        `${ratioSet} ${source.name} -> ${row.ratio} ${JSON.stringify(row.box)}\n`,
      );
      images.push(row);
    }
    sets.push({ ratioSet, images });
  } finally {
    await harness.close();
  }
}

process.stdout.write(
  `${JSON.stringify({ ok: true, recipe: 'smart-crop-e2e', sets })}\n`,
);
