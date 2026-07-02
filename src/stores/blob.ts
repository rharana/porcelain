import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import type { BlobStore } from '../core/store.js';

/**
 * Blob adapters for mirrored images. Keys are content-addressed
 * (`<project>/<sha256>.<ext>`) so writes are idempotent.
 */

const EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
};

function mimeForKey(key: string): string {
  const ext = key.split('.').pop() ?? '';
  return EXT_MIME[ext] ?? 'application/octet-stream';
}

export class FsBlobStore implements BlobStore {
  constructor(private readonly dir: string) {}

  private pathFor(key: string): string {
    const safe = normalize(key).replace(/^([.][.][/\\])+/, '');
    if (safe.includes('..')) throw new Error(`unsafe blob key: ${key}`);
    return join(this.dir, safe);
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    const path = this.pathFor(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }

  async get(key: string): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    try {
      const bytes = await readFile(this.pathFor(key));
      return { bytes, contentType: mimeForKey(key) };
    } catch {
      return null;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await stat(this.pathFor(key));
      return true;
    } catch {
      return false;
    }
  }
}

export class S3BlobStore implements BlobStore {
  private client: import('@aws-sdk/client-s3').S3Client | undefined;

  constructor(
    private readonly bucket: string,
    private readonly prefix = '',
  ) {}

  private async s3() {
    if (!this.client) {
      const { S3Client } = await import('@aws-sdk/client-s3');
      this.client = new S3Client({});
    }
    return this.client;
  }

  private keyFor(key: string): string {
    return this.prefix ? `${this.prefix.replace(/\/$/, '')}/${key}` : key;
  }

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    const { PutObjectCommand } = await import('@aws-sdk/client-s3');
    await (await this.s3()).send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.keyFor(key),
        Body: bytes,
        ContentType: contentType,
      }),
    );
  }

  async get(key: string): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    try {
      const out = await (await this.s3()).send(
        new GetObjectCommand({ Bucket: this.bucket, Key: this.keyFor(key) }),
      );
      const bytes = await out.Body!.transformToByteArray();
      return { bytes, contentType: out.ContentType ?? mimeForKey(key) };
    } catch (err) {
      if ((err as { name?: string }).name === 'NoSuchKey') return null;
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    const { HeadObjectCommand } = await import('@aws-sdk/client-s3');
    try {
      await (await this.s3()).send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: this.keyFor(key) }),
      );
      return true;
    } catch {
      return false;
    }
  }
}

export class MemoryBlobStore implements BlobStore {
  private blobs = new Map<string, { bytes: Uint8Array; contentType: string }>();

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    this.blobs.set(key, { bytes, contentType });
  }

  async get(key: string): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    return this.blobs.get(key) ?? null;
  }

  async exists(key: string): Promise<boolean> {
    return this.blobs.has(key);
  }
}
