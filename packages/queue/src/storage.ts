import { DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

/** Blob storage for one-time media results. Objects are ALREADY client-side encrypted when they get here. */
export interface ObjectStore {
  put(key: string, data: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer | undefined>;
  delete(key: string): Promise<void>;
  ping?(): Promise<void>;
}

export interface S3Config {
  endpoint?: string | undefined;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Self-hosted S3 servers need path-style addressing. */
  forcePathStyle?: boolean;
  /** SSE-S3 header on every put (default 'AES256'). */
  sse?: 'AES256' | 'none';
}

/**
 * S3 / MinIO. Every object is also written with SSE-S3 (AES256) on top of our client-side encryption;
 * a bucket lifecycle rule (docker-compose: 1 day) deletes anything a client never downloaded.
 */
export class S3ObjectStore implements ObjectStore {
  readonly #s3: S3Client;
  readonly #bucket: string;
  readonly #sse: boolean;
  constructor(cfg: S3Config) {
    this.#bucket = cfg.bucket;
    this.#sse = (cfg.sse ?? 'AES256') === 'AES256';
    this.#s3 = new S3Client({
      region: cfg.region,
      ...(cfg.endpoint ? { endpoint: cfg.endpoint } : {}),
      forcePathStyle: cfg.forcePathStyle ?? true,
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    });
  }

  async put(key: string, data: Buffer, contentType: string): Promise<void> {
    await this.#s3.send(new PutObjectCommand({ Bucket: this.#bucket, Key: key, Body: data, ContentType: contentType, ...(this.#sse ? { ServerSideEncryption: 'AES256' as const } : {}) }));
  }

  async get(key: string): Promise<Buffer | undefined> {
    try {
      const r = await this.#s3.send(new GetObjectCommand({ Bucket: this.#bucket, Key: key }));
      const bytes = await r.Body?.transformToByteArray();
      return bytes ? Buffer.from(bytes) : undefined;
    } catch (e) {
      if ((e as { name?: string }).name === 'NoSuchKey') return undefined;
      throw e;
    }
  }

  async delete(key: string): Promise<void> {
    await this.#s3.send(new DeleteObjectCommand({ Bucket: this.#bucket, Key: key }));
  }

  async ping(): Promise<void> {
    await this.#s3.send(new HeadBucketCommand({ Bucket: this.#bucket }));
  }
}

export class MemoryObjectStore implements ObjectStore {
  readonly objects = new Map<string, { data: Buffer; contentType: string }>();
  async put(key: string, data: Buffer, contentType: string) {
    this.objects.set(key, { data: Buffer.from(data), contentType });
  }
  async get(key: string) {
    return this.objects.get(key)?.data;
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
}
