/**
 * Minimal uncompressed PNG as a data URL (ported from Evan Wallace ThumbHash, MIT).
 * RGBA must not be premultiplied by alpha.
 */
export function rgbaToPngDataURL(
  width: number,
  height: number,
  rgba: Uint8Array | Uint8ClampedArray,
): string {
  const row = width * 4 + 1;
  const idat = 6 + height * (5 + row);
  const bytes: number[] = [
    137,
    80,
    78,
    71,
    13,
    10,
    26,
    10,
    0,
    0,
    0,
    13,
    73,
    72,
    68,
    82,
    0,
    0,
    width >> 8,
    width & 255,
    0,
    0,
    height >> 8,
    height & 255,
    8,
    6,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    idat >>> 24,
    (idat >> 16) & 255,
    (idat >> 8) & 255,
    idat & 255,
    73,
    68,
    65,
    84,
    120,
    1,
  ];
  const table = [
    0, 498536548, 997073096, 651767980, 1994146192, 1802195444, 1303535960,
    1342533948, -306674912, -267414716, -690576408, -882789492, -1687895376,
    -2032938284, -1609899400, -1111625188,
  ];
  let a = 1;
  let b = 0;
  for (let y = 0, i = 0, end = row - 1; y < height; y++, end += row - 1) {
    bytes.push(
      y + 1 < height ? 0 : 1,
      row & 255,
      row >> 8,
      ~row & 255,
      (row >> 8) ^ 255,
      0,
    );
    for (b = (b + a) % 65521; i < end; i++) {
      const u = rgba[i]! & 255;
      bytes.push(u);
      a = (a + u) % 65521;
      b = (b + a) % 65521;
    }
  }
  bytes.push(
    b >> 8,
    b & 255,
    a >> 8,
    a & 255,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    73,
    69,
    78,
    68,
    174,
    66,
    96,
    130,
  );
  for (const [start, endExclusive] of [
    [12, 29],
    [37, 41 + idat],
  ] as const) {
    let c = ~0;
    for (let i = start; i < endExclusive; i++) {
      c ^= bytes[i]!;
      c = (c >>> 4) ^ table[c & 15]!;
      c = (c >>> 4) ^ table[c & 15]!;
    }
    c = ~c;
    bytes.push(c >>> 24, (c >> 16) & 255, (c >> 8) & 255, c & 255);
  }
  return `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}`;
}
