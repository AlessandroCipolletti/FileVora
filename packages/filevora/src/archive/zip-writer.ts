import { Readable } from 'node:stream';
import { sanitizeArchivePath } from './naming.js';
import { crc32Finish, crc32Init, crc32Update } from './crc32.js';

export interface ZipStreamEntry {
  /** UTF-8 path inside the archive (no leading slash). */
  name: string;
  size: number;
  source: () => Readable;
  modifiedAt?: Date;
}

export interface ZipStreamHandle {
  stream: Readable;
  contentLength: number;
  abort: (reason?: Error) => void;
}

const SIG_LFH = 0x0403_4b50;
const SIG_DD = 0x0807_4b50;
const SIG_CD = 0x0201_4b50;
const SIG_EOCD = 0x0605_4b50;
const SIG_Z64_EOCD = 0x0606_4b50;
const SIG_Z64_LOCATOR = 0x0706_4b50;

const GP_UTF8 = 0x0800;
const GP_DATA_DESC = 0x0008;

const MAX_UINT32 = 0xffff_ffff;

type PlannedEntry = {
  nameBytes: Buffer;
  size: number;
  localHeaderOffset: number;
};

function sizeNeedsZip64(size: number): boolean {
  return size >= MAX_UINT32;
}

function offsetNeedsZip64(offset: number): boolean {
  return offset >= MAX_UINT32;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear());
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  return {
    time: (hours << 11) | (minutes << 5) | seconds,
    date: ((year - 1980) << 9) | (month << 5) | day,
  };
}

function zip64LocalExtra(size: number): Buffer {
  const buf = Buffer.alloc(20);
  buf.writeUInt16LE(0x0001, 0);
  buf.writeUInt16LE(16, 2);
  buf.writeBigUInt64LE(BigInt(size), 4);
  buf.writeBigUInt64LE(BigInt(size), 12);
  return buf;
}

function zip64CentralExtra(size: number, offset: number): Buffer | undefined {
  const zip64Size = sizeNeedsZip64(size);
  const zip64Offset = offsetNeedsZip64(offset);
  if (!zip64Size && !zip64Offset) return undefined;
  let payloadLen = 0;
  if (zip64Size) payloadLen += 16;
  if (zip64Offset) payloadLen += 8;
  const payload = Buffer.alloc(payloadLen);
  let pos = 0;
  if (zip64Size) {
    payload.writeBigUInt64LE(BigInt(size), pos);
    pos += 8;
    payload.writeBigUInt64LE(BigInt(size), pos);
    pos += 8;
  }
  if (zip64Offset) {
    payload.writeBigUInt64LE(BigInt(offset), pos);
  }
  const extra = Buffer.alloc(4 + payloadLen);
  extra.writeUInt16LE(0x0001, 0);
  extra.writeUInt16LE(payloadLen, 2);
  payload.copy(extra, 4);
  return extra;
}

function localFileHeader(
  nameBytes: Buffer,
  size: number,
  modifiedAt?: Date,
): Buffer {
  const zip64 = sizeNeedsZip64(size);
  const extra = zip64 ? zip64LocalExtra(size) : Buffer.alloc(0);
  const buf = Buffer.alloc(30 + nameBytes.length + extra.length);
  let o = 0;
  buf.writeUInt32LE(SIG_LFH, o);
  o += 4;
  buf.writeUInt16LE(zip64 ? 45 : 20, o);
  o += 2;
  buf.writeUInt16LE(GP_UTF8 | GP_DATA_DESC, o);
  o += 2;
  buf.writeUInt16LE(0, o);
  o += 2;
  const stamp = dosDateTime(modifiedAt ?? new Date());
  buf.writeUInt16LE(stamp.time, o);
  o += 2;
  buf.writeUInt16LE(stamp.date, o);
  o += 2;
  buf.writeUInt32LE(0, o);
  o += 4;
  if (zip64) {
    buf.writeUInt32LE(MAX_UINT32, o);
    o += 4;
    buf.writeUInt32LE(MAX_UINT32, o);
    o += 4;
  } else {
    buf.writeUInt32LE(0, o);
    o += 4;
    buf.writeUInt32LE(0, o);
    o += 4;
  }
  buf.writeUInt16LE(nameBytes.length, o);
  o += 2;
  buf.writeUInt16LE(extra.length, o);
  o += 2;
  nameBytes.copy(buf, o);
  o += nameBytes.length;
  extra.copy(buf, o);
  return buf;
}

function dataDescriptor(crc: number, size: number): Buffer {
  if (sizeNeedsZip64(size)) {
    const buf = Buffer.alloc(24);
    buf.writeUInt32LE(SIG_DD, 0);
    buf.writeUInt32LE(crc >>> 0, 4);
    buf.writeBigUInt64LE(BigInt(size), 8);
    buf.writeBigUInt64LE(BigInt(size), 16);
    return buf;
  }
  const buf = Buffer.alloc(16);
  buf.writeUInt32LE(SIG_DD, 0);
  buf.writeUInt32LE(crc >>> 0, 4);
  buf.writeUInt32LE(size, 8);
  buf.writeUInt32LE(size, 12);
  return buf;
}

function centralDirectoryEntry(input: {
  nameBytes: Buffer;
  size: number;
  crc: number;
  localHeaderOffset: number;
  modifiedAt?: Date;
}): Buffer {
  const { nameBytes, size, crc, localHeaderOffset, modifiedAt } = input;
  const zip64Size = sizeNeedsZip64(size);
  const zip64Offset = offsetNeedsZip64(localHeaderOffset);
  const extra = zip64CentralExtra(size, localHeaderOffset) ?? Buffer.alloc(0);
  const stamp = dosDateTime(modifiedAt ?? new Date());
  const buf = Buffer.alloc(46 + nameBytes.length + extra.length);
  let o = 0;
  buf.writeUInt32LE(SIG_CD, o);
  o += 4;
  buf.writeUInt16LE(45, o);
  o += 2;
  buf.writeUInt16LE(zip64Size || zip64Offset ? 45 : 20, o);
  o += 2;
  buf.writeUInt16LE(GP_UTF8 | GP_DATA_DESC, o);
  o += 2;
  buf.writeUInt16LE(0, o);
  o += 2;
  buf.writeUInt16LE(stamp.time, o);
  o += 2;
  buf.writeUInt16LE(stamp.date, o);
  o += 2;
  buf.writeUInt32LE(crc >>> 0, o);
  o += 4;
  if (zip64Size) {
    buf.writeUInt32LE(MAX_UINT32, o);
    o += 4;
    buf.writeUInt32LE(MAX_UINT32, o);
    o += 4;
  } else {
    buf.writeUInt32LE(size, o);
    o += 4;
    buf.writeUInt32LE(size, o);
    o += 4;
  }
  buf.writeUInt16LE(nameBytes.length, o);
  o += 2;
  buf.writeUInt16LE(extra.length, o);
  o += 2;
  buf.writeUInt16LE(0, o);
  o += 2;
  buf.writeUInt16LE(0, o);
  o += 2;
  buf.writeUInt16LE(0, o);
  o += 2;
  buf.writeUInt32LE(0, o);
  o += 4;
  if (zip64Offset) {
    buf.writeUInt32LE(MAX_UINT32, o);
  } else {
    buf.writeUInt32LE(localHeaderOffset, o);
  }
  o += 4;
  nameBytes.copy(buf, o);
  o += nameBytes.length;
  extra.copy(buf, o);
  return buf;
}

function planEntries(entries: ZipStreamEntry[]): PlannedEntry[] {
  let offset = 0;
  const planned: PlannedEntry[] = [];
  for (const entry of entries) {
    const name = sanitizeArchivePath(entry.name);
    const nameBytes = Buffer.from(name, 'utf8');
    const zip64 = sizeNeedsZip64(entry.size);
    const localLen = 30 + nameBytes.length + (zip64 ? 20 : 0);
    const descLen = zip64 ? 24 : 16;
    planned.push({
      nameBytes,
      size: entry.size,
      localHeaderOffset: offset,
    });
    offset += localLen + entry.size + descLen;
  }
  return planned;
}

function centralDirectorySize(planned: PlannedEntry[]): number {
  let size = 0;
  for (const entry of planned) {
    const extra = zip64CentralExtra(entry.size, entry.localHeaderOffset);
    size += 46 + entry.nameBytes.length + (extra ? extra.length : 0);
  }
  return size;
}

function zipTailSize(
  entryCount: number,
  centralSize: number,
  centralOffset: number,
): number {
  const needZip64 =
    entryCount > 0xffff ||
    centralSize >= MAX_UINT32 ||
    centralOffset >= MAX_UINT32;
  return (needZip64 ? 56 + 20 : 0) + 22;
}

/** Total ZIP size for STORE entries with data descriptors (includes Zip64 tail when needed). */
export function computeContentLength(entries: ZipStreamEntry[]): number {
  const planned = planEntries(entries);
  let size = 0;
  for (const entry of planned) {
    const zip64 = sizeNeedsZip64(entry.size);
    const localLen = 30 + entry.nameBytes.length + (zip64 ? 20 : 0);
    const descLen = zip64 ? 24 : 16;
    size += localLen + entry.size + descLen;
  }
  const centralOffset = size;
  const centralSize = centralDirectorySize(planned);
  size += centralSize;
  size += zipTailSize(planned.length, centralSize, centralOffset);
  return size;
}

function offsetAfterEntries(planned: PlannedEntry[]): number {
  if (planned.length === 0) return 0;
  const last = planned.at(-1)!;
  const zip64 = sizeNeedsZip64(last.size);
  const localLen = 30 + last.nameBytes.length + (zip64 ? 20 : 0);
  const descLen = zip64 ? 24 : 16;
  return last.localHeaderOffset + localLen + last.size + descLen;
}

function buildZipTail(
  entryCount: number,
  centralOffset: number,
  centralChunks: Buffer[],
): Buffer[] {
  const centralSize = centralChunks.reduce((n, b) => n + b.length, 0);
  const needZip64 =
    entryCount > 0xffff ||
    centralSize >= MAX_UINT32 ||
    centralOffset >= MAX_UINT32;

  const tail: Buffer[] = [...centralChunks];
  if (needZip64) {
    const z64 = Buffer.alloc(56);
    let o = 0;
    z64.writeUInt32LE(SIG_Z64_EOCD, o);
    o += 4;
    z64.writeBigUInt64LE(44n, o);
    o += 8;
    z64.writeUInt16LE(45, o);
    o += 2;
    z64.writeUInt16LE(45, o);
    o += 2;
    z64.writeUInt32LE(0, o);
    o += 4;
    z64.writeUInt32LE(0, o);
    o += 4;
    z64.writeBigUInt64LE(BigInt(entryCount), o);
    o += 8;
    z64.writeBigUInt64LE(BigInt(entryCount), o);
    o += 8;
    z64.writeBigUInt64LE(BigInt(centralSize), o);
    o += 8;
    z64.writeBigUInt64LE(BigInt(centralOffset), o);
    tail.push(z64);

    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(SIG_Z64_LOCATOR, 0);
    locator.writeUInt32LE(0, 4);
    locator.writeBigUInt64LE(BigInt(centralOffset + centralSize), 8);
    locator.writeUInt32LE(1, 16);
    tail.push(locator);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  if (needZip64) {
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(MAX_UINT32, 12);
    eocd.writeUInt32LE(MAX_UINT32, 16);
  } else {
    eocd.writeUInt16LE(entryCount, 8);
    eocd.writeUInt16LE(entryCount, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(centralOffset, 16);
  }
  eocd.writeUInt16LE(0, 20);
  tail.push(eocd);
  return tail;
}

async function pushChunk(stream: Readable, chunk: Buffer): Promise<void> {
  if (!stream.push(chunk)) {
    await new Promise<void>((resolve) => stream.once('drain', resolve));
  }
}

async function pumpEntry(
  stream: Readable,
  source: Readable,
  onData: (chunk: Buffer) => void,
  onAbort: () => boolean,
): Promise<void> {
  for await (const chunk of source) {
    if (onAbort()) {
      source.destroy();
      throw new Error('ZIP stream aborted');
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    onData(buf);
    await pushChunk(stream, buf);
  }
}

/** Assemble a STORE-mode ZIP with UTF-8 names, data descriptors, and Zip64 when needed. */
export type ZipStreamHooks = {
  /** Called before each entry body is streamed; throw to abort the ZIP. */
  beforeEntry?: (index: number) => void | Promise<void>;
};

export function createZipStream(
  entries: ZipStreamEntry[],
  hooks?: ZipStreamHooks,
): ZipStreamHandle {
  const normalized = entries.map((entry) => ({
    ...entry,
    name: sanitizeArchivePath(entry.name),
  }));
  const contentLength = computeContentLength(normalized);
  let aborted = false;
  let abortError: Error | undefined;
  let activeSource: Readable | undefined;

  const stream = new Readable({ read() {} });

  const abort = (reason?: Error) => {
    aborted = true;
    abortError = reason ?? new Error('ZIP stream aborted');
    activeSource?.destroy(abortError);
    stream.destroy(abortError);
  };

  void (async () => {
    try {
      const planned = planEntries(normalized);
      const finished: Array<{
        nameBytes: Buffer;
        size: number;
        crc: number;
        localHeaderOffset: number;
        modifiedAt?: Date;
      }> = [];
      for (let i = 0; i < normalized.length; i += 1) {
        if (aborted) throw abortError ?? new Error('ZIP stream aborted');
        await hooks?.beforeEntry?.(i);
        if (aborted) throw abortError ?? new Error('ZIP stream aborted');
        const entry = normalized[i]!;
        const plan = planned[i]!;
        const header = localFileHeader(
          plan.nameBytes,
          entry.size,
          entry.modifiedAt,
        );
        await pushChunk(stream, header);
        let crc = crc32Init();
        let written = 0;
        activeSource = entry.source();
        await pumpEntry(
          stream,
          activeSource,
          (chunk) => {
            crc = crc32Update(crc, chunk);
            written += chunk.length;
          },
          () => aborted,
        );
        activeSource = undefined;
        if (written !== entry.size) {
          throw new Error(
            `ZIP entry ${entry.name}: expected ${entry.size} bytes, got ${written}`,
          );
        }
        const finishedCrc = crc32Finish(crc);
        await pushChunk(stream, dataDescriptor(finishedCrc, entry.size));
        finished.push({
          nameBytes: plan.nameBytes,
          size: entry.size,
          crc: finishedCrc,
          localHeaderOffset: plan.localHeaderOffset,
          modifiedAt: entry.modifiedAt,
        });
      }
      const centralChunks = finished.map((entry) =>
        centralDirectoryEntry(entry),
      );
      const tail = buildZipTail(
        finished.length,
        offsetAfterEntries(planned),
        centralChunks,
      );
      for (const chunk of tail) {
        await pushChunk(stream, chunk);
      }
      stream.push(null);
    } catch (err) {
      stream.destroy(err instanceof Error ? err : new Error(String(err)));
    }
  })();

  return { stream, contentLength, abort };
}
