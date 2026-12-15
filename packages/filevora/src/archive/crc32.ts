/** Streaming CRC-32 (PKZIP polynomial). */

export function crc32Init(): number {
  return 0xff_ff_ff_ff;
}

export function crc32Update(crc: number, chunk: Uint8Array): number {
  let state = crc;
  for (let i = 0; i < chunk.length; i += 1) {
    const byte = chunk[i]!;
    state ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      state = state & 1 ? (state >>> 1) ^ 0xed_b8_83_20 : state >>> 1;
    }
  }
  return state;
}

export function crc32Finish(crc: number): number {
  return (crc ^ 0xff_ff_ff_ff) >>> 0;
}

export function crc32Of(chunk: Uint8Array): number {
  return crc32Finish(crc32Update(crc32Init(), chunk));
}
