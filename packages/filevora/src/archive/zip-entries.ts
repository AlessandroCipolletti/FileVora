import { Readable } from 'node:stream';
import type { StorageDriver } from '../types/index.js';
import type { ArchiveItem } from '../types/index.js';
import type { ZipStreamEntry } from './zip-writer.js';

function objectEntrySource(
  storage: StorageDriver,
  key: string,
  size: number,
): () => Readable {
  return () => {
    const output = new Readable({ read() {} });
    void (async () => {
      try {
        const web = await storage.getObject(key);
        const body = Readable.fromWeb(
          web as import('node:stream/web').ReadableStream,
        );
        let written = 0;
        for await (const chunk of body) {
          written += Buffer.isBuffer(chunk) ? chunk.length : chunk.byteLength;
          if (!output.push(chunk)) {
            await new Promise<void>((resolve) => output.once('drain', resolve));
          }
        }
        if (written !== size) {
          throw new Error(
            `Archive object ${key}: expected ${size} bytes, read ${written}`,
          );
        }
        output.push(null);
      } catch (error) {
        output.destroy(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    })();
    return output;
  };
}

export function zipEntriesFromArchiveItems(
  storage: StorageDriver,
  items: ArchiveItem[],
): ZipStreamEntry[] {
  return items.map((item) => ({
    name: item.entryName,
    size: item.bytes,
    source: objectEntrySource(storage, item.storageKey, item.bytes),
  }));
}
