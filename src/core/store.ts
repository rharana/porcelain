import type { Edge, Entity, EntityType } from './types.js';

/** What adapters persist and return. `data` is the entity payload. */
export interface StoredItem {
  sk: string;
  type: string;
  state?: string;
  repo?: string;
  updatedAt: string;
  data: Record<string, unknown>;
  edgeSks?: string[];
}

export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

export interface ListOptions {
  state?: string;
  repo?: string;
  updatedSince?: string;
  limit?: number;
  cursor?: string;
}

export interface PrefixOptions {
  limit?: number;
  cursor?: string;
  descending?: boolean;
}

export interface EventRecord {
  guid: string;
  event: string;
  action?: string;
  repo?: string;
  receivedAt: string;
  payload?: unknown;
  truncated?: boolean;
  summary: string[];
}

/**
 * The Store port. Adapters: DynamoStore (AWS), SqliteStore (self-hosted),
 * MemoryStore (tests). A PostgresStore would implement exactly this surface.
 */
export interface Store {
  init(): Promise<void>;

  /**
   * Last-write-wins upsert: applies when the incoming updatedAt is >= the
   * stored one (or the entity is new), reconciling edge items (stale edges
   * are removed, new ones written). Returns whether the write was applied.
   */
  upsertEntity(projectId: string, entity: Entity, edges: Edge[]): Promise<boolean>;

  /** Removes the item and every edge it registered. */
  deleteEntity(projectId: string, sk: string): Promise<void>;

  getBySk(projectId: string, sk: string): Promise<StoredItem | null>;

  /** Recency-ordered listing of one entity type (GSI1 in DynamoDB). */
  listByType(projectId: string, type: EntityType, opts?: ListOptions): Promise<Page<StoredItem>>;

  /** Range scan on the sort key: edges, comments, attachments, audit. */
  listBySkPrefix(projectId: string, prefix: string, opts?: PrefixOptions): Promise<Page<StoredItem>>;

  /** Idempotency: true if this delivery GUID was seen for the first time. */
  recordDelivery(guid: string, ttlSeconds: number): Promise<boolean>;

  putEvent(projectId: string, ev: EventRecord, ttlSeconds: number): Promise<void>;
  listEvents(projectId: string, opts?: PrefixOptions): Promise<Page<EventRecord>>;

  getMeta(projectId: string, key: string): Promise<unknown | null>;
  setMeta(projectId: string, key: string, value: unknown): Promise<void>;

  close?(): Promise<void>;
}

/** Blob port for mirrored images. */
export interface BlobStore {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<{ bytes: Uint8Array; contentType: string } | null>;
  exists(key: string): Promise<boolean>;
}
