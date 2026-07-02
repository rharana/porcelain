import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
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

const PREFIX_END = '￿';
const PURGE_EVERY = 500;

/**
 * SQLite adapter over the built-in node:sqlite module (no native deps).
 * Schema in docs/03-data-model.md; edges and events are items rows.
 */
export class SqliteStore implements Store {
  private db!: DatabaseSync;
  private writes = 0;

  constructor(private readonly path: string) {}

  async init(): Promise<void> {
    // Deferred import: keeps node:sqlite (22.5+ builtin) out of bundles that
    // configure a different store, e.g. the Lambda artifacts.
    const { DatabaseSync } = await import('node:sqlite');
    if (this.path !== ':memory:') mkdirSync(dirname(this.path), { recursive: true });
    this.db = new DatabaseSync(this.path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS items (
        project_id TEXT NOT NULL,
        sk TEXT NOT NULL,
        type TEXT NOT NULL,
        state TEXT,
        repo TEXT,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL,
        edge_sks TEXT,
        expires_at INTEGER,
        PRIMARY KEY (project_id, sk)
      );
      CREATE INDEX IF NOT EXISTS items_by_type ON items (project_id, type, updated_at DESC, sk DESC);
      CREATE TABLE IF NOT EXISTS deliveries (
        guid TEXT PRIMARY KEY,
        received_at TEXT NOT NULL,
        expires_at INTEGER
      );
    `);
    this.purgeExpired();
  }

  private purgeExpired(): void {
    const now = epochSeconds();
    this.db.prepare('DELETE FROM items WHERE expires_at IS NOT NULL AND expires_at < ?').run(now);
    this.db.prepare('DELETE FROM deliveries WHERE expires_at IS NOT NULL AND expires_at < ?').run(now);
  }

  private maybePurge(): void {
    if (++this.writes % PURGE_EVERY === 0) this.purgeExpired();
  }

  async upsertEntity(projectId: string, entity: Entity, edges: Edge[]): Promise<boolean> {
    const sk = skFor(entity);
    const existing = this.db
      .prepare('SELECT updated_at, edge_sks FROM items WHERE project_id = ? AND sk = ?')
      .get(projectId, sk) as { updated_at: string; edge_sks: string | null } | undefined;
    if (existing && existing.updated_at > entity.updatedAt) return false;

    const newEdgeSks = edges.map((e) => e.sk);
    this.db.exec('BEGIN');
    try {
      const stale = (JSON.parse(existing?.edge_sks ?? '[]') as string[]).filter(
        (s) => !newEdgeSks.includes(s),
      );
      const del = this.db.prepare('DELETE FROM items WHERE project_id = ? AND sk = ?');
      for (const s of stale) del.run(projectId, s);

      const put = this.db.prepare(`
        INSERT OR REPLACE INTO items (project_id, sk, type, state, repo, updated_at, data, edge_sks, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `);
      put.run(
        projectId,
        sk,
        entity.type,
        entity.state ?? null,
        entity.repo ?? null,
        entity.updatedAt,
        JSON.stringify(entity.data),
        JSON.stringify(newEdgeSks),
      );
      for (const e of edges) {
        put.run(projectId, e.sk, 'edge', null, null, e.updatedAt, JSON.stringify(e.data), null);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.maybePurge();
    return true;
  }

  async deleteEntity(projectId: string, sk: string): Promise<void> {
    const existing = this.db
      .prepare('SELECT edge_sks FROM items WHERE project_id = ? AND sk = ?')
      .get(projectId, sk) as { edge_sks: string | null } | undefined;
    const del = this.db.prepare('DELETE FROM items WHERE project_id = ? AND sk = ?');
    for (const edge of JSON.parse(existing?.edge_sks ?? '[]') as string[]) del.run(projectId, edge);
    del.run(projectId, sk);
  }

  async getBySk(projectId: string, sk: string): Promise<StoredItem | null> {
    const row = this.db
      .prepare('SELECT * FROM items WHERE project_id = ? AND sk = ?')
      .get(projectId, sk) as ItemRow | undefined;
    return row ? rowToItem(row) : null;
  }

  async listByType(projectId: string, type: EntityType, opts: ListOptions = {}): Promise<Page<StoredItem>> {
    const limit = opts.limit ?? 30;
    const cur = decodeCursor<{ u: string; sk: string }>(opts.cursor);
    const conds = ['project_id = ?', 'type = ?'];
    const params: unknown[] = [projectId, type];
    if (opts.state) {
      conds.push('state = ?');
      params.push(opts.state);
    }
    if (opts.repo) {
      conds.push('repo = ?');
      params.push(opts.repo);
    }
    if (opts.updatedSince) {
      conds.push('updated_at >= ?');
      params.push(opts.updatedSince);
    }
    if (cur) {
      conds.push('(updated_at < ? OR (updated_at = ? AND sk < ?))');
      params.push(cur.u, cur.u, cur.sk);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM items WHERE ${conds.join(' AND ')} ORDER BY updated_at DESC, sk DESC LIMIT ?`,
      )
      .all(...(params as never[]), limit + 1) as unknown as ItemRow[];
    return pageFrom(rows, limit, (last) => ({ u: last.updated_at, sk: last.sk }));
  }

  async listBySkPrefix(projectId: string, prefix: string, opts: PrefixOptions = {}): Promise<Page<StoredItem>> {
    const limit = opts.limit ?? 30;
    const cur = decodeCursor<{ sk: string }>(opts.cursor);
    const conds = ['project_id = ?', 'sk >= ?', 'sk < ?'];
    const params: unknown[] = [projectId, prefix, prefix + PREFIX_END];
    if (cur) {
      conds.push(opts.descending ? 'sk < ?' : 'sk > ?');
      params.push(cur.sk);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM items WHERE ${conds.join(' AND ')} ORDER BY sk ${opts.descending ? 'DESC' : 'ASC'} LIMIT ?`,
      )
      .all(...(params as never[]), limit + 1) as unknown as ItemRow[];
    return pageFrom(rows, limit, (last) => ({ sk: last.sk }));
  }

  async recordDelivery(guid: string, ttlSeconds: number): Promise<boolean> {
    try {
      this.db
        .prepare('INSERT INTO deliveries (guid, received_at, expires_at) VALUES (?, ?, ?)')
        .run(guid, new Date().toISOString(), epochSeconds() + ttlSeconds);
      return true;
    } catch (err) {
      if (String(err).includes('UNIQUE') || String(err).includes('PRIMARY KEY')) return false;
      throw err;
    }
  }

  async putEvent(projectId: string, ev: EventRecord, ttlSeconds: number): Promise<void> {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO items (project_id, sk, type, state, repo, updated_at, data, edge_sks, expires_at)
         VALUES (?, ?, 'event', ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        projectId,
        `EVENT#${ev.receivedAt}#${ev.guid}`,
        ev.action ?? null,
        ev.repo ?? null,
        ev.receivedAt,
        JSON.stringify(ev),
        epochSeconds() + ttlSeconds,
      );
    this.maybePurge();
  }

  async listEvents(projectId: string, opts: PrefixOptions = {}): Promise<Page<EventRecord>> {
    const page = await this.listBySkPrefix(projectId, 'EVENT#', { ...opts, descending: true });
    return {
      items: page.items.map((i) => i.data as unknown as EventRecord),
      nextCursor: page.nextCursor,
    };
  }

  async getMeta(projectId: string, key: string): Promise<unknown | null> {
    const row = this.db
      .prepare('SELECT data FROM items WHERE project_id = ? AND sk = ?')
      .get(projectId, `META#${key}`) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : null;
  }

  async setMeta(projectId: string, key: string, value: unknown): Promise<void> {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO items (project_id, sk, type, state, repo, updated_at, data, edge_sks, expires_at)
         VALUES (?, ?, 'meta', NULL, NULL, ?, ?, NULL, NULL)`,
      )
      .run(projectId, `META#${key}`, new Date().toISOString(), JSON.stringify(value));
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

interface ItemRow {
  project_id: string;
  sk: string;
  type: string;
  state: string | null;
  repo: string | null;
  updated_at: string;
  data: string;
  edge_sks: string | null;
  expires_at: number | null;
}

function rowToItem(row: ItemRow): StoredItem {
  return {
    sk: row.sk,
    type: row.type,
    state: row.state ?? undefined,
    repo: row.repo ?? undefined,
    updatedAt: row.updated_at,
    data: JSON.parse(row.data),
    edgeSks: row.edge_sks ? (JSON.parse(row.edge_sks) as string[]) : undefined,
  };
}

function pageFrom(
  rows: ItemRow[],
  limit: number,
  cursorOf: (last: ItemRow) => unknown,
): Page<StoredItem> {
  const hasMore = rows.length > limit;
  const slice = rows.slice(0, limit);
  const last = slice[slice.length - 1];
  return {
    items: slice.map(rowToItem),
    nextCursor: hasMore && last ? encodeCursor(cursorOf(last)) : undefined,
  };
}
