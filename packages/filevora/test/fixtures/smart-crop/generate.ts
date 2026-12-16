/**
 * Rebuilds the committed smart-crop fixture set.
 *
 * Painted rectangles and ellipses only. Nothing is downloaded.
 * Subject boxes in labels.json are the bounding box of those pixels,
 * normalized to the image, and checked against a PNG read-back.
 *
 *   node --experimental-strip-types packages/filevora/test/fixtures/smart-crop/generate.ts
 */
import { readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

type Rgb = readonly [number, number, number];

type Rect = { x: number; y: number; w: number; h: number };

type Command =
  | {
      op: 'rect';
      x: number;
      y: number;
      w: number;
      h: number;
      color: Rgb;
      subject: boolean;
    }
  | {
      op: 'ellipse';
      cx: number;
      cy: number;
      rx: number;
      ry: number;
      color: Rgb;
      subject: boolean;
    }
  | {
      op: 'noise';
      x: number;
      y: number;
      w: number;
      h: number;
      seed: number;
      subject: boolean;
    };

type Scene = {
  file: string;
  width: number;
  height: number;
  background: Rgb;
  tags: string[];
  commands: Command[];
};

const STUDIO: Rgb = [94, 98, 104];
const WARM: Rgb = [108, 86, 74];
const COOL: Rgb = [72, 86, 98];
const NIGHT: Rgb = [24, 26, 30];
const SKY: Rgb = [64, 104, 152];
const GROUND: Rgb = [54, 82, 46];
const SKIN: Rgb = [244, 208, 178];
const SHIRT: Rgb = [255, 180, 160];
const PRODUCT: Rgb = [240, 240, 246];
const BAND: Rgb = [255, 186, 48];
const SUN: Rgb = [255, 216, 64];
const LEAF: Rgb = [176, 220, 96];
const TRUNK: Rgb = [140, 92, 56];
const WHITE: Rgb = [255, 255, 255];

const REQUIRED_TAGS = [
  'portrait',
  'group',
  'product',
  'landscape',
  'small-subject',
  'text',
] as const;

function person(cx: number, cy: number, scale: number): Command[] {
  return [
    {
      op: 'ellipse',
      cx,
      cy: cy - 78 * scale,
      rx: 26 * scale,
      ry: 32 * scale,
      color: SKIN,
      subject: true,
    },
    {
      op: 'ellipse',
      cx,
      cy: cy + 36 * scale,
      rx: 44 * scale,
      ry: 70 * scale,
      color: SHIRT,
      subject: true,
    },
  ];
}

function glyphs(
  x: number,
  y: number,
  h: number,
  widths: number[],
  seed: number,
): Command[] {
  const commands: Command[] = [];
  let cursor = x;
  for (let index = 0; index < widths.length; index++) {
    const w = widths[index] ?? 0;
    commands.push({
      op: 'noise',
      x: cursor,
      y,
      w,
      h,
      seed: seed + index * 17,
      subject: true,
    });
    cursor += w + 12;
  }
  return commands;
}

function scene(
  file: string,
  width: number,
  height: number,
  background: Rgb,
  tags: string[],
  commands: Command[],
): Scene {
  return { file, width, height, background, tags, commands };
}

const SCENES: Scene[] = [
  scene(
    'portrait-center.png',
    360,
    640,
    STUDIO,
    ['portrait'],
    person(180, 340, 1.45),
  ),
  scene(
    'portrait-left.png',
    480,
    640,
    WARM,
    ['portrait'],
    person(150, 330, 1.3),
  ),
  scene(
    'portrait-right.png',
    400,
    640,
    COOL,
    ['portrait'],
    person(260, 340, 1.2),
  ),
  scene(
    'portrait-small.png',
    480,
    640,
    STUDIO,
    ['portrait', 'small-subject'],
    person(320, 200, 0.42),
  ),
  scene(
    'portrait-on-wide.png',
    640,
    360,
    COOL,
    ['portrait'],
    person(470, 188, 0.85),
  ),
  scene(
    'portrait-square.png',
    640,
    640,
    WARM,
    ['portrait'],
    person(320, 340, 1.55),
  ),
  scene(
    'group-tight.png',
    640,
    480,
    STUDIO,
    ['group'],
    [
      ...person(230, 250, 0.85),
      ...person(320, 240, 0.9),
      ...person(410, 255, 0.82),
    ],
  ),
  scene(
    'group-wide.png',
    640,
    360,
    WARM,
    ['group'],
    [
      ...person(120, 190, 0.62),
      ...person(320, 188, 0.66),
      ...person(520, 194, 0.6),
    ],
  ),
  scene(
    'group-portrait.png',
    480,
    640,
    COOL,
    ['group', 'portrait'],
    [...person(175, 300, 1.05), ...person(320, 330, 1.0)],
  ),
  scene(
    'group-square.png',
    640,
    640,
    STUDIO,
    ['group'],
    [
      ...person(210, 280, 0.8),
      ...person(320, 250, 0.85),
      ...person(430, 285, 0.78),
      ...person(320, 400, 0.72),
    ],
  ),
  scene(
    'product-center.png',
    640,
    480,
    STUDIO,
    ['product'],
    [
      {
        op: 'rect',
        x: 200,
        y: 130,
        w: 240,
        h: 210,
        color: PRODUCT,
        subject: true,
      },
      { op: 'rect', x: 248, y: 200, w: 144, h: 36, color: BAND, subject: true },
    ],
  ),
  scene(
    'product-left.png',
    640,
    400,
    WARM,
    ['product'],
    [
      {
        op: 'rect',
        x: 48,
        y: 80,
        w: 190,
        h: 230,
        color: PRODUCT,
        subject: true,
      },
      { op: 'rect', x: 78, y: 160, w: 120, h: 28, color: BAND, subject: true },
    ],
  ),
  scene(
    'product-portrait.png',
    360,
    640,
    COOL,
    ['product'],
    [
      {
        op: 'rect',
        x: 110,
        y: 70,
        w: 140,
        h: 460,
        color: PRODUCT,
        subject: true,
      },
      { op: 'rect', x: 136, y: 250, w: 88, h: 32, color: BAND, subject: true },
    ],
  ),
  scene(
    'product-square.png',
    640,
    640,
    STUDIO,
    ['product'],
    [
      {
        op: 'rect',
        x: 170,
        y: 150,
        w: 300,
        h: 320,
        color: PRODUCT,
        subject: true,
      },
      { op: 'rect', x: 230, y: 280, w: 180, h: 40, color: BAND, subject: true },
    ],
  ),
  scene(
    'product-small.png',
    640,
    480,
    WARM,
    ['product', 'small-subject'],
    [
      {
        op: 'rect',
        x: 460,
        y: 48,
        w: 72,
        h: 56,
        color: PRODUCT,
        subject: true,
      },
    ],
  ),
  scene(
    'landscape-sun.png',
    640,
    360,
    SKY,
    ['landscape'],
    [
      { op: 'rect', x: 0, y: 0, w: 640, h: 210, color: SKY, subject: false },
      {
        op: 'rect',
        x: 0,
        y: 210,
        w: 640,
        h: 150,
        color: GROUND,
        subject: false,
      },
      {
        op: 'ellipse',
        cx: 470,
        cy: 92,
        rx: 42,
        ry: 42,
        color: SUN,
        subject: true,
      },
    ],
  ),
  scene(
    'landscape-tree.png',
    640,
    480,
    SKY,
    ['landscape'],
    [
      { op: 'rect', x: 0, y: 0, w: 640, h: 280, color: SKY, subject: false },
      {
        op: 'rect',
        x: 0,
        y: 280,
        w: 640,
        h: 200,
        color: GROUND,
        subject: false,
      },
      {
        op: 'ellipse',
        cx: 180,
        cy: 230,
        rx: 78,
        ry: 56,
        color: LEAF,
        subject: true,
      },
      {
        op: 'rect',
        x: 164,
        y: 270,
        w: 32,
        h: 110,
        color: TRUNK,
        subject: true,
      },
    ],
  ),
  scene(
    'landscape-square.png',
    640,
    640,
    SKY,
    ['landscape'],
    [
      { op: 'rect', x: 0, y: 0, w: 640, h: 360, color: SKY, subject: false },
      {
        op: 'rect',
        x: 0,
        y: 360,
        w: 640,
        h: 280,
        color: GROUND,
        subject: false,
      },
      {
        op: 'ellipse',
        cx: 420,
        cy: 180,
        rx: 54,
        ry: 54,
        color: SUN,
        subject: true,
      },
    ],
  ),
  scene(
    'landscape-foreground.png',
    640,
    400,
    SKY,
    ['landscape'],
    [
      { op: 'rect', x: 0, y: 0, w: 640, h: 220, color: SKY, subject: false },
      {
        op: 'rect',
        x: 0,
        y: 220,
        w: 640,
        h: 180,
        color: GROUND,
        subject: false,
      },
      {
        op: 'rect',
        x: 240,
        y: 250,
        w: 160,
        h: 80,
        color: WHITE,
        subject: true,
      },
    ],
  ),
  scene(
    'small-corner.png',
    640,
    360,
    NIGHT,
    ['small-subject'],
    [
      {
        op: 'ellipse',
        cx: 560,
        cy: 64,
        rx: 22,
        ry: 18,
        color: WHITE,
        subject: true,
      },
    ],
  ),
  scene(
    'small-portrait.png',
    360,
    640,
    NIGHT,
    ['small-subject'],
    [{ op: 'rect', x: 48, y: 500, w: 46, h: 34, color: WHITE, subject: true }],
  ),
  scene(
    'text-banner.png',
    640,
    360,
    NIGHT,
    ['text'],
    [...glyphs(80, 148, 52, [70, 36, 96, 44, 88], 11)],
  ),
  scene(
    'text-portrait.png',
    360,
    640,
    NIGHT,
    ['text'],
    [
      ...glyphs(36, 160, 40, [78, 48, 90], 21),
      ...glyphs(36, 220, 40, [60, 100, 40], 31),
      ...glyphs(36, 280, 40, [88, 52, 70], 41),
    ],
  ),
  scene(
    'text-square.png',
    640,
    640,
    NIGHT,
    ['text'],
    [
      ...glyphs(80, 200, 44, [90, 48, 110, 60], 51),
      ...glyphs(80, 268, 44, [70, 120, 40, 80], 61),
      ...glyphs(80, 336, 44, [100, 56, 84], 71),
    ],
  ),
];

function paintPixel(
  data: Uint8Array,
  mask: Uint8Array,
  width: number,
  x: number,
  y: number,
  color: Rgb,
  subject: boolean,
): void {
  const index = y * width + x;
  const offset = index * 4;
  data[offset] = color[0];
  data[offset + 1] = color[1];
  data[offset + 2] = color[2];
  data[offset + 3] = 255;
  if (subject) mask[index] = 1;
}

function noiseByte(x: number, y: number, seed: number): number {
  let n = Math.imul(x + seed * 13, 374761393) ^ Math.imul(y + 1, 668265263);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return (n >>> 0) % 2 === 0 ? 255 : 214;
}

function paint(sceneSpec: Scene): { data: Uint8Array; mask: Uint8Array } {
  const { width, height, background } = sceneSpec;
  const data = new Uint8Array(width * height * 4);
  const mask = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      paintPixel(data, mask, width, x, y, background, false);
    }
  }
  for (const command of sceneSpec.commands) {
    if (command.op === 'rect' || command.op === 'noise') {
      const x0 = Math.max(0, command.x);
      const y0 = Math.max(0, command.y);
      const x1 = Math.min(width, command.x + command.w);
      const y1 = Math.min(height, command.y + command.h);
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const color =
            command.op === 'noise'
              ? ([
                  noiseByte(x, y, command.seed),
                  noiseByte(x, y, command.seed + 3),
                  noiseByte(x, y, command.seed + 7),
                ] as const)
              : command.color;
          paintPixel(data, mask, width, x, y, color, command.subject);
        }
      }
      continue;
    }
    const rx2 = command.rx * command.rx;
    const ry2 = command.ry * command.ry;
    const x0 = Math.max(0, Math.floor(command.cx - command.rx));
    const y0 = Math.max(0, Math.floor(command.cy - command.ry));
    const x1 = Math.min(width - 1, Math.ceil(command.cx + command.rx));
    const y1 = Math.min(height - 1, Math.ceil(command.cy + command.ry));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x + 0.5 - command.cx;
        const dy = y + 0.5 - command.cy;
        if ((dx * dx) / rx2 + (dy * dy) / ry2 > 1) continue;
        paintPixel(data, mask, width, x, y, command.color, command.subject);
      }
    }
  }
  return { data, mask };
}

function subjectBounds(mask: Uint8Array, width: number, height: number): Rect {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (mask[y * width + x] !== 1) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) {
    throw new Error('scene has no subject pixels');
  }
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

function normalizedSubject(
  box: Rect,
  width: number,
  height: number,
): { x: number; y: number; width: number; height: number } {
  const subject = {
    x: box.x / width,
    y: box.y / height,
    width: box.w / width,
    height: box.h / height,
  };
  const back = subjectPixels(subject, width, height);
  if (
    back.x !== box.x ||
    back.y !== box.y ||
    back.width !== box.w ||
    back.height !== box.h
  ) {
    throw new Error(
      `subject box does not round-trip (${box.x},${box.y},${box.w},${box.h})`,
    );
  }
  return subject;
}

function subjectPixels(
  subject: { x: number; y: number; width: number; height: number },
  width: number,
  height: number,
): { x: number; y: number; width: number; height: number } {
  const x = Math.round(subject.x * width);
  const y = Math.round(subject.y * height);
  const right = Math.round((subject.x + subject.width) * width);
  const bottom = Math.round((subject.y + subject.height) * height);
  return { x, y, width: right - x, height: bottom - y };
}

function assertScene(sceneSpec: Scene, box: Rect): void {
  const long = Math.max(sceneSpec.width, sceneSpec.height);
  if (long !== 640) {
    throw new Error(`${sceneSpec.file} long side is ${long}, expected 640`);
  }
  if (Math.min(sceneSpec.width, sceneSpec.height) < 64) {
    throw new Error(`${sceneSpec.file} short side is under 64`);
  }
  if (
    box.x < 1 ||
    box.y < 1 ||
    box.x + box.w > sceneSpec.width - 1 ||
    box.y + box.h > sceneSpec.height - 1
  ) {
    throw new Error(
      `${sceneSpec.file} subject touches the frame ${box.x},${box.y} ${box.w}x${box.h}`,
    );
  }
}

async function writeScene(
  dir: string,
  sceneSpec: Scene,
): Promise<{
  file: string;
  subject: { x: number; y: number; width: number; height: number };
  tags: string[];
}> {
  const { data, mask } = paint(sceneSpec);
  const box = subjectBounds(mask, sceneSpec.width, sceneSpec.height);
  assertScene(sceneSpec, box);
  const subject = normalizedSubject(box, sceneSpec.width, sceneSpec.height);
  const filePath = path.join(dir, sceneSpec.file);
  await sharp(data, {
    raw: { width: sceneSpec.width, height: sceneSpec.height, channels: 4 },
  })
    .png({ compressionLevel: 9 })
    .toFile(filePath);

  const back = await sharp(filePath).ensureAlpha().raw().toBuffer({
    resolveWithObject: true,
  });
  if (
    back.info.width !== sceneSpec.width ||
    back.info.height !== sceneSpec.height ||
    back.data.length !== data.length ||
    !back.data.equals(Buffer.from(data))
  ) {
    throw new Error(`${sceneSpec.file} PNG read-back does not match the paint`);
  }

  console.log(
    `${sceneSpec.file} ${sceneSpec.width}x${sceneSpec.height} subject ${box.x},${box.y} ${box.w}x${box.h} [${sceneSpec.tags.join(', ')}]`,
  );
  return { file: sceneSpec.file, subject, tags: sceneSpec.tags };
}

function assertSet(
  images: { file: string; tags: string[] }[],
  scenes: Scene[],
): void {
  if (images.length < 20 || images.length > 30) {
    throw new Error(`expected about 24 images, painted ${images.length}`);
  }
  const tags = new Set(images.flatMap((image) => image.tags));
  for (const tag of REQUIRED_TAGS) {
    if (!tags.has(tag)) throw new Error(`missing tag ${tag}`);
  }
  const widePortrait = scenes.find(
    (item) => item.file === 'portrait-on-wide.png',
  );
  if (
    !widePortrait ||
    widePortrait.width <= widePortrait.height ||
    !widePortrait.tags.includes('portrait')
  ) {
    throw new Error('portrait-on-wide.png must be a portrait on a wide canvas');
  }
  const files = new Set(images.map((image) => image.file));
  if (files.size !== images.length)
    throw new Error('duplicate fixture file name');
}

async function main(): Promise<void> {
  const dir = import.meta.dirname;
  const images = [];
  for (const sceneSpec of SCENES) {
    images.push(await writeScene(dir, sceneSpec));
  }
  assertSet(images, SCENES);
  const keep = new Set(SCENES.map((item) => item.file));
  for (const entry of readdirSync(dir)) {
    if (entry.endsWith('.png') && !keep.has(entry)) {
      unlinkSync(path.join(dir, entry));
    }
  }
  writeFileSync(
    path.join(dir, 'labels.json'),
    `${JSON.stringify({ images }, null, 2)}\n`,
  );
  console.log(`wrote ${images.length} images to ${dir}`);
}

await main();
