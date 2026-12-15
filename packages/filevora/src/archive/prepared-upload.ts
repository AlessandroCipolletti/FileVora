import type { Readable } from 'node:stream';
import { fail } from '../errors/error.js';
import type { StorageDriver, StoredObject } from '../types/index.js';

const MULTIPART_THRESHOLD = 8 * 1024 * 1024;
const PART_SIZE = 8 * 1024 * 1024;

async function* readableToChunks(body: Readable): AsyncIterable<Uint8Array> {
  for await (const chunk of body) {
    yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  }
}

type PartUploader = StorageDriver & {
  createMultipartUpload: NonNullable<StorageDriver['createMultipartUpload']>;
  completeMultipartUpload: NonNullable<
    StorageDriver['completeMultipartUpload']
  >;
  abortMultipartUpload: NonNullable<StorageDriver['abortMultipartUpload']>;
  putUploadPart: NonNullable<StorageDriver['putUploadPart']>;
};

function canMultipartUpload(storage: StorageDriver): storage is PartUploader {
  return Boolean(
    storage.capabilities().multipart &&
    storage.createMultipartUpload &&
    storage.completeMultipartUpload &&
    storage.abortMultipartUpload &&
    storage.putUploadPart,
  );
}

async function uploadMultipart(
  storage: PartUploader,
  input: {
    key: string;
    contentLength: number;
    stream: Readable;
  },
): Promise<StoredObject> {
  const upload = await storage.createMultipartUpload({
    key: input.key,
    contentType: 'application/zip',
  });
  let uploadedBytes = 0;
  try {
    const parts: Array<{ partNumber: number; etag: string }> = [];
    let buffer = Buffer.alloc(0);
    let partNumber = 0;
    for await (const chunk of readableToChunks(input.stream)) {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= PART_SIZE) {
        partNumber += 1;
        const body = buffer.subarray(0, PART_SIZE);
        buffer = buffer.subarray(PART_SIZE);
        uploadedBytes += body.byteLength;
        const uploaded = await storage.putUploadPart({
          key: input.key,
          uploadId: upload.uploadId,
          partNumber,
          body,
        });
        parts.push({ partNumber, etag: uploaded.etag });
      }
    }
    if (buffer.length > 0) {
      partNumber += 1;
      uploadedBytes += buffer.byteLength;
      const uploaded = await storage.putUploadPart({
        key: input.key,
        uploadId: upload.uploadId,
        partNumber,
        body: buffer,
      });
      parts.push({ partNumber, etag: uploaded.etag });
    }
    if (uploadedBytes !== input.contentLength) {
      throw fail('STORAGE_UNAVAILABLE', {
        message: 'Prepared archive byte length did not match the ZIP plan.',
      });
    }
    return storage.completeMultipartUpload({
      key: input.key,
      uploadId: upload.uploadId,
      parts,
    });
  } catch (error) {
    await storage.abortMultipartUpload(upload).catch(() => undefined);
    throw error;
  }
}

/** Upload a prepared-mode ZIP to a temporary object key. */
export async function uploadPreparedArchiveZip(input: {
  storage: StorageDriver;
  key: string;
  contentLength: number;
  stream: Readable;
}): Promise<StoredObject> {
  if (input.contentLength <= 0) {
    throw fail('STORAGE_UNAVAILABLE', {
      message: 'Prepared archive has no content.',
    });
  }
  if (
    input.contentLength >= MULTIPART_THRESHOLD &&
    canMultipartUpload(input.storage)
  ) {
    return uploadMultipart(input.storage, input);
  }
  const stored = await input.storage.putObject({
    key: input.key,
    body: readableToChunks(input.stream),
    contentType: 'application/zip',
  });
  if (stored.bytes !== input.contentLength) {
    throw fail('STORAGE_UNAVAILABLE', {
      message: 'Prepared archive byte length did not match the ZIP plan.',
    });
  }
  return stored;
}
