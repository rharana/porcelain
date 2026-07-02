import type { BlobConfig, PorcelainConfig, StoreConfig } from '../core/config.js';
import type { BlobStore, Store } from '../core/store.js';

/**
 * Adapter selection. Dynamic imports keep each deployment lean: Lambda
 * bundles never load node:sqlite, containers never load the AWS SDK.
 * Precedence: explicit config block, then environment, then defaults.
 */

export function resolveStoreConfig(config: PorcelainConfig): StoreConfig {
  if (config.store) return config.store;
  const kind = process.env['PORCELAIN_STORE'];
  if (kind === 'dynamo' || process.env['PORCELAIN_TABLE']) {
    const table = process.env['PORCELAIN_TABLE'];
    if (!table) throw new Error('PORCELAIN_TABLE is required for the dynamo store');
    return { kind: 'dynamo', table, region: process.env['AWS_REGION'] };
  }
  if (kind === 'memory') return { kind: 'memory' };
  return { kind: 'sqlite', path: process.env['PORCELAIN_SQLITE_PATH'] ?? './data/porcelain.db' };
}

export function resolveBlobConfig(config: PorcelainConfig): BlobConfig {
  if (config.blobs) return config.blobs;
  const bucket = process.env['PORCELAIN_BLOB_BUCKET'];
  if (bucket) return { kind: 's3', bucket, prefix: process.env['PORCELAIN_BLOB_PREFIX'] ?? '' };
  if (!config.images.enabled) return { kind: 'none' };
  return { kind: 'fs', dir: process.env['PORCELAIN_BLOB_DIR'] ?? './data/images' };
}

export async function createStore(cfg: StoreConfig): Promise<Store> {
  switch (cfg.kind) {
    case 'sqlite': {
      const { SqliteStore } = await import('./sqlite.js');
      return new SqliteStore(cfg.path);
    }
    case 'dynamo': {
      const { DynamoStore } = await import('./dynamo.js');
      return new DynamoStore(cfg.table, cfg.region);
    }
    case 'memory': {
      const { MemoryStore } = await import('./memory.js');
      return new MemoryStore();
    }
  }
}

export async function createBlobStore(cfg: BlobConfig): Promise<BlobStore | undefined> {
  switch (cfg.kind) {
    case 'fs': {
      const { FsBlobStore } = await import('./blob.js');
      return new FsBlobStore(cfg.dir);
    }
    case 's3': {
      const { S3BlobStore } = await import('./blob.js');
      return new S3BlobStore(cfg.bucket, cfg.prefix);
    }
    case 'memory': {
      const { MemoryBlobStore } = await import('./blob.js');
      return new MemoryBlobStore();
    }
    case 'none':
      return undefined;
  }
}
