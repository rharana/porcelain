import type {
  EventRecord,
  ListOptions,
  Page,
  PrefixOptions,
  Store,
  StoredItem,
} from '../core/store.js';
import type { Edge, Entity, EntityType } from '../core/types.js';
import { decodeCursor, encodeCursor, epochSeconds, skFor } from '../core/util.js';

/** In-memory Store: tests and ephemeral demos. Mirrors adapter semantics. */
export class MemoryStore implements Store {
  private items = new Map<string, Map<string, StoredItem & { expiresAt?: number }>>();
  private events = new Map<string, EventRecord[]>();
  private deliveries = new Map<string, number>();
  private meta = new Map<string, unknown>();

  async init(): Promise<void> {}

  private project(projectId: string) {
    let m = this.items.get(projectId);
    if (!m) {
      m = new Map();
      this.items.set(projectId, m);
    }
    return m;
  }

  async upsertEntity(projectId: string, entity: Entity, edges: Edge[]): Promise<boolean> {
    const m = this.project(projectId);
    const sk = skFor(entity);
    const existing = m.get(sk);
    if (existing && existing.updatedAt > entity.updatedAt) return false;

    const newEdgeSks = edges.map((e) => e.sk);
    for (const stale of existing?.edgeSks ?? []) {
      if (!newEdgeSks.includes(stale)) m.delete(stale);
    }
    m.set(sk, {
      sk,
      type: entity.type,
      state: entity.state,
      repo: entity.repo,
      updatedAt: entity.updatedAt,
      data: entity.data,
      edgeSks: newEdgeSks,
    });
    for (const e of edges) {
      m.set(e.sk, {
        sk: e.sk,
        type: 'edge',
        updatedAt: e.updatedAt,
        data: e.data as unknown as Record<string, unknown>,
      });
    }
    return true;
  }

  async deleteEntity(projectId: string, sk: string): Promise<void> {
    const m = this.project(projectId);
    const existing = m.get(sk);
    for (const edge of existing?.edgeSks ?? []) m.delete(edge);
    m.delete(sk);
  }

  async getBySk(projectId: string, sk: string): Promise<StoredItem | null> {
    return this.project(projectId).get(sk) ?? null;
  }

  async listByType(projectId: string, type: EntityType, opts: ListOptions = {}): Promise<Page<StoredItem>> {
    const limit = opts.limit ?? 30;
    let all = [...this.project(projectId).values()].filter((i) => i.type === type);
    if (opts.state) all = all.filter((i) => i.state === opts.state);
    if (opts.repo) all = all.filter((i) => i.repo === opts.repo);
    if (opts.updatedSince) all = all.filter((i) => i.updatedAt >= opts.updatedSince!);
    all.sort((a, b) => (a.updatedAt === b.updatedAt ? (a.sk < b.sk ? 1 : -1) : a.updatedAt < b.updatedAt ? 1 : -1));
    const offset = decodeCursor<number>(opts.cursor) ?? 0;
    const slice = all.slice(offset, offset + limit);
    return {
      items: slice,
      nextCursor: offset + limit < all.length ? encodeCursor(offset + limit) : undefined,
    };
  }

  async listBySkPrefix(projectId: string, prefix: string, opts: PrefixOptions = {}): Promise<Page<StoredItem>> {
    const limit = opts.limit ?? 30;
    const all = [...this.project(projectId).values()]
      .filter((i) => i.sk.startsWith(prefix))
      .sort((a, b) => (opts.descending ? (a.sk < b.sk ? 1 : -1) : a.sk > b.sk ? 1 : -1));
    const offset = decodeCursor<number>(opts.cursor) ?? 0;
    const slice = all.slice(offset, offset + limit);
    return {
      items: slice,
      nextCursor: offset + limit < all.length ? encodeCursor(offset + limit) : undefined,
    };
  }

  async recordDelivery(guid: string, ttlSeconds: number): Promise<boolean> {
    const now = epochSeconds();
    const existing = this.deliveries.get(guid);
    if (existing !== undefined && existing > now) return false;
    this.deliveries.set(guid, now + ttlSeconds);
    return true;
  }

  async putEvent(projectId: string, ev: EventRecord): Promise<void> {
    const list = this.events.get(projectId) ?? [];
    list.unshift(ev);
    this.events.set(projectId, list.slice(0, 1000));
  }

  async listEvents(projectId: string, opts: PrefixOptions = {}): Promise<Page<EventRecord>> {
    const limit = opts.limit ?? 30;
    const all = this.events.get(projectId) ?? [];
    const offset = decodeCursor<number>(opts.cursor) ?? 0;
    return {
      items: all.slice(offset, offset + limit),
      nextCursor: offset + limit < all.length ? encodeCursor(offset + limit) : undefined,
    };
  }

  async getMeta(projectId: string, key: string): Promise<unknown | null> {
    return this.meta.get(`${projectId}|${key}`) ?? null;
  }

  async setMeta(projectId: string, key: string, value: unknown): Promise<void> {
    this.meta.set(`${projectId}|${key}`, value);
  }
}
