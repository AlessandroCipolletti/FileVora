import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { ResolvedConfig } from '../config/load.js';
import { fail } from '../errors/error.js';
import { sha256 } from '../ids.js';
import { redactString } from '../redact.js';
import type {
  AbortMultipartInput,
  CompleteMultipartInput,
  MultipartInit,
  MultipartUpload,
  ObjectMetadata,
  PutObjectInput,
  SignDownloadInput,
  SignedUrl,
  SignPartInput,
  StorageBatchDeleteResult,
  StorageCapabilities,
  StorageDriver,
  StoredObject,
} from '../types/index.js';
import {
  deleteFailure,
  deleteOneByOne,
  runPool,
  uniqueKeys,
} from './batch-delete.js';

type S3Settings = ResolvedConfig['storage']['s3'];

/** S3 DeleteObjects accepts at most 1000 keys per request. */
const DELETE_BATCH = 1000;
/** Concurrent DeleteObjects requests. */
const DELETE_BATCH_CONCURRENCY = 4;
/** Concurrent single deletes when a gateway lacks DeleteObjects. */
const DELETE_SINGLE_CONCURRENCY = 8;

export function createS3Storage(settings: S3Settings): StorageDriver {
  const client = new S3Client({
    region: settings.region,
    endpoint: settings.endpoint,
    forcePathStyle: settings.forcePathStyle,
    credentials: settings.accessKeyId
      ? {
          accessKeyId: settings.accessKeyId,
          secretAccessKey: settings.secretAccessKey ?? '',
          ...(settings.sessionToken
            ? { sessionToken: settings.sessionToken }
            : {}),
        }
      : undefined,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  const bucket = settings.bucket;

  return {
    capabilities(): StorageCapabilities {
      return {
        driver: 's3',
        multipart: true,
        presignedUpload: true,
        presignedDownload: true,
        rangeReads: true,
      };
    },
    async putObject(input: PutObjectInput): Promise<StoredObject> {
      const body =
        input.body instanceof Uint8Array
          ? input.body
          : await collect(input.body);
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: input.key,
          Body: body,
          ContentType: input.contentType,
        }),
      );
      return {
        key: input.key,
        bytes: body.byteLength,
        etag: sha256(body),
        checksum: sha256(body),
      };
    },
    async getObject(key: string): Promise<ReadableStream<Uint8Array>> {
      const result = await client.send(
        new GetObjectCommand({ Bucket: bucket, Key: key }),
      );
      if (!result.Body) throw fail('STORAGE_UNAVAILABLE');
      return result.Body.transformToWebStream() as ReadableStream<Uint8Array>;
    },
    async headObject(key: string): Promise<ObjectMetadata | null> {
      try {
        const result = await client.send(
          new HeadObjectCommand({ Bucket: bucket, Key: key }),
        );
        return {
          key,
          bytes: result.ContentLength ?? 0,
          etag: result.ETag ?? null,
          contentType: result.ContentType ?? null,
        };
      } catch (error) {
        if (statusOf(error) === 404) return null;
        throw fail('STORAGE_UNAVAILABLE', {
          message: 'Could not read the object head.',
        });
      }
    },
    async deleteObject(key: string): Promise<void> {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
    async deleteObjects(keys: string[]): Promise<StorageBatchDeleteResult> {
      const unique = uniqueKeys(keys);
      const batches: string[][] = [];
      for (let index = 0; index < unique.length; index += DELETE_BATCH) {
        batches.push(unique.slice(index, index + DELETE_BATCH));
      }
      const result: StorageBatchDeleteResult = { deleted: 0, errors: [] };
      const removeOne = async (key: string) => {
        await client.send(
          new DeleteObjectCommand({ Bucket: bucket, Key: key }),
        );
      };
      await runPool(batches, DELETE_BATCH_CONCURRENCY, async (batch) => {
        try {
          // DeleteObjects is checksum-required; with
          // requestChecksumCalculation WHEN_REQUIRED the SDK still adds it.
          const response = await client.send(
            new DeleteObjectsCommand({
              Bucket: bucket,
              Delete: {
                Objects: batch.map((Key) => ({ Key })),
                Quiet: true,
              },
            }),
          );
          const failed = (response.Errors ?? []).map((error) => ({
            key: error.Key ?? '',
            code: error.Code ?? 'STORAGE_UNAVAILABLE',
            message: redactString(
              error.Message ?? 'The object could not be deleted.',
            ),
          }));
          result.errors.push(...failed);
          result.deleted += batch.length - failed.length;
        } catch (error) {
          if (isNotImplemented(error)) {
            const single = await deleteOneByOne(
              removeOne,
              batch,
              DELETE_SINGLE_CONCURRENCY,
            );
            result.deleted += single.deleted;
            result.errors.push(...single.errors);
            return;
          }
          const failure = deleteFailure(error);
          result.errors.push(...batch.map((key) => ({ key, ...failure })));
        }
      });
      return result;
    },
    async createMultipartUpload(
      input: MultipartInit,
    ): Promise<MultipartUpload> {
      const result = await client.send(
        new CreateMultipartUploadCommand({
          Bucket: bucket,
          Key: input.key,
          ContentType: input.contentType,
        }),
      );
      if (!result.UploadId)
        throw fail('STORAGE_UNAVAILABLE', {
          message: 'S3 did not return an upload id.',
        });
      return { key: input.key, uploadId: result.UploadId };
    },
    async signPutObject(input: {
      key: string;
      contentType: string;
      contentLength: number;
      expiresInSeconds: number;
    }): Promise<SignedUrl> {
      const url = await getSignedUrl(
        client,
        new PutObjectCommand({
          Bucket: bucket,
          Key: input.key,
          ContentType: input.contentType,
          ContentLength: input.contentLength,
        }),
        { expiresIn: input.expiresInSeconds },
      );
      return {
        url,
        headers: { 'content-type': input.contentType },
        expiresAt: new Date(
          Date.now() + input.expiresInSeconds * 1000,
        ).toISOString(),
      };
    },
    async signUploadPart(input: SignPartInput): Promise<SignedUrl> {
      const url = await getSignedUrl(
        client,
        new UploadPartCommand({
          Bucket: bucket,
          Key: input.key,
          UploadId: input.uploadId,
          PartNumber: input.partNumber,
        }),
        { expiresIn: input.expiresInSeconds },
      );
      return {
        url,
        headers: {},
        expiresAt: new Date(
          Date.now() + input.expiresInSeconds * 1000,
        ).toISOString(),
      };
    },
    async completeMultipartUpload(
      input: CompleteMultipartInput,
    ): Promise<StoredObject> {
      await client.send(
        new CompleteMultipartUploadCommand({
          Bucket: bucket,
          Key: input.key,
          UploadId: input.uploadId,
          MultipartUpload: {
            Parts: input.parts.map((part) => ({
              PartNumber: part.partNumber,
              ETag: part.etag,
            })),
          },
        }),
      );
      const head = await client.send(
        new HeadObjectCommand({ Bucket: bucket, Key: input.key }),
      );
      return {
        key: input.key,
        bytes: head.ContentLength ?? 0,
        etag: head.ETag ?? '',
        checksum: null,
      };
    },
    async abortMultipartUpload(input: AbortMultipartInput): Promise<void> {
      await client.send(
        new AbortMultipartUploadCommand({
          Bucket: bucket,
          Key: input.key,
          UploadId: input.uploadId,
        }),
      );
    },
    async signDownload(input: SignDownloadInput): Promise<SignedUrl> {
      const url = await getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket: bucket,
          Key: input.key,
          ResponseContentType: input.contentType,
          ...(input.fileName
            ? {
                ResponseContentDisposition: `attachment; filename="${input.fileName}"`,
              }
            : {}),
        }),
        { expiresIn: input.expiresInSeconds },
      );
      return {
        url,
        headers: {},
        expiresAt: new Date(
          Date.now() + input.expiresInSeconds * 1000,
        ).toISOString(),
      };
    },
    async getObjectRange(
      key: string,
      start: number,
      end: number,
    ): Promise<Uint8Array> {
      const result = await client.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          Range: `bytes=${start}-${end}`,
        }),
      );
      if (!result.Body) throw fail('STORAGE_UNAVAILABLE');
      return result.Body.transformToByteArray();
    },
    async list(
      prefix: string,
    ): Promise<
      Array<{ key: string; bytes: number; modifiedAt: string | null }>
    > {
      const found: Array<{
        key: string;
        bytes: number;
        modifiedAt: string | null;
      }> = [];
      let token: string | undefined;
      do {
        const result = await client.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            ...(prefix ? { Prefix: prefix } : {}),
            ContinuationToken: token,
          }),
        );
        for (const item of result.Contents ?? []) {
          if (!item.Key || !item.Key.startsWith(prefix)) continue;
          found.push({
            key: item.Key,
            bytes: item.Size ?? 0,
            modifiedAt: item.LastModified?.toISOString() ?? null,
          });
        }
        token = result.IsTruncated ? result.NextContinuationToken : undefined;
      } while (token);
      return found;
    },
    async close(): Promise<void> {
      client.destroy();
    },
  };
}

async function collect(body: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

/** S3-compatible gateways without DeleteObjects answer 501 NotImplemented. */
function isNotImplemented(error: unknown): boolean {
  if (statusOf(error) === 501) return true;
  if (!error || typeof error !== 'object') return false;
  const named = error as { name?: unknown; Code?: unknown };
  return named.name === 'NotImplemented' || named.Code === 'NotImplemented';
}

function statusOf(error: unknown): number | undefined {
  if (error && typeof error === 'object' && '$metadata' in error) {
    const metadata = (error as { $metadata?: { httpStatusCode?: number } })
      .$metadata;
    return metadata?.httpStatusCode;
  }
  return undefined;
}
