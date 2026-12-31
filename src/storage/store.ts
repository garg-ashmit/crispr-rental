import type { Readable } from 'node:stream';
import { AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client, UploadPartCommand } from '@aws-sdk/client-s3';
import { type S3Settings, presignGet } from './presign.js';

export class TooLargeError extends Error {}
/** At most this much of a file is in memory while it is written (also the size of one part). */
const PART_BYTES = 8 * 1024 * 1024;

/** Where the files of listings are. */
export interface FileStore {
  /** Writes a stream without holding the whole file. Longer than maxBytes: TooLargeError, and nothing is kept. Returns the size. */
  put(key: string, body: AsyncIterable<Buffer>, maxBytes: number): Promise<number>;
  get(key: string): Promise<AsyncIterable<Buffer> | undefined>;
  delete(key: string): Promise<void>;
  /** A short-lived link that always downloads and never opens. */
  link(key: string, filename: string): string;
}

export class S3Store implements FileStore {
  private readonly client: S3Client;
  constructor(private readonly s: S3Settings, private readonly bucket: string) {
    this.client = new S3Client({
      endpoint: s.endpoint, region: s.region, forcePathStyle: s.forcePathStyle, credentials: { accessKeyId: s.accessKey, secretAccessKey: s.secretKey },
      // Not every S3 server knows the newer default checksums.
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  async put(key: string, body: AsyncIterable<Buffer>, maxBytes: number): Promise<number> {
    const to = { Bucket: this.bucket, Key: key };
    let total = 0;
    let held: Buffer[] = [];
    let size = 0;
    let upload: { id: string; parts: { ETag: string; PartNumber: number }[] } | undefined;
    const flush = async () => {
      upload ??= { id: (await this.client.send(new CreateMultipartUploadCommand({ ...to, ContentType: 'application/octet-stream' }))).UploadId!, parts: [] };
      const PartNumber = upload.parts.length + 1;
      const r = await this.client.send(new UploadPartCommand({ ...to, UploadId: upload.id, PartNumber, Body: Buffer.concat(held) }));
      upload.parts.push({ ETag: r.ETag!, PartNumber });
      held = [];
      size = 0;
    };
    try {
      for await (const chunk of body) {
        total += chunk.length;
        if (total > maxBytes) throw new TooLargeError('too large');
        held.push(chunk);
        size += chunk.length;
        if (size >= PART_BYTES) await flush();
      }
      if (!upload) await this.client.send(new PutObjectCommand({ ...to, Body: Buffer.concat(held), ContentType: 'application/octet-stream' }));
      else {
        if (size) await flush();
        await this.client.send(new CompleteMultipartUploadCommand({ ...to, UploadId: upload.id, MultipartUpload: { Parts: upload.parts } }));
      }
      return total;
    } catch (e) {
      if (upload) await this.client.send(new AbortMultipartUploadCommand({ ...to, UploadId: upload.id })).catch(() => undefined);
      throw e;
    }
  }

  async get(key: string): Promise<AsyncIterable<Buffer> | undefined> {
    try {
      return (await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }))).Body as unknown as Readable;
    } catch (e) {
      if ((e as { name?: string }).name === 'NoSuchKey') return undefined;
      throw e;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  link(key: string, filename: string): string {
    return presignGet(this.s, this.bucket, key, { filename });
  }
}
