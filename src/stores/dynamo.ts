import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  BatchWriteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import type {
  EventRecord,
  ListOptions,
  Page,
  PrefixOptions,
  Store,
  StoredItem,
} from '../core/store.js';
import type { Edge, Entity, EntityType } from '../core/types.js';
import { chunk, decodeCursor, encodeCursor, epochSeconds, skFor } from '../core/util.js';

const GSI1 = 'gsi1';
const MAX_FILTER_PAGES = 10;

/**
 * DynamoDB single-table adapter (docs/03-data-model.md). Provisioned capacity
 * within the permanent free tier; GSI1 provides recency listings per type.
 */
export class DynamoStore implements Store {
  private readonly doc: DynamoDBDocumentClient;

  constructor(
    private readonly table: string,
    region?: string,
    client?: DynamoDBClient,
  ) {
    this.doc = DynamoDBDocumentClient.from(
      client ?? new DynamoDBClient(region ? { region } : {}),
      { marshallOptions: { removeUndefinedValues: true } },
    );
  }

  async init(): Promise<void> {}

  private pk(projectId: string): string {
    return `PROJECT#${projectId}`;
  }

  async upsertEntity(projectId: string, entity: Entity, edges: Edge[]): Promise<boolean> {
    const pk = this.pk(projectId);
    const sk = skFor(entity);
    const existing = await this.doc.send(
      new GetCommand({ TableName: this.table, Key: { pk, sk }, ConsistentRead: true }),
    );
    const prev = existing.Item as (StoredItem & { edgeSks?: string[] }) | undefined;
    if (prev && prev.updatedAt > entity.updatedAt) return false;

    const newEdgeSks = edges.map((e) => e.sk);
    const writes: object[] = [];
    for (const stale of prev?.edgeSks ?? []) {
      if (!newEdgeSks.includes(stale)) writes.push({ DeleteRequest: { Key: { pk, sk: stale } } });
    }
    writes.push({
      PutRequest: {
        Item: {
          pk,
          sk,
          type: entity.type,
          state: entity.state,
          repo: entity.repo,
          updatedAt: entity.updatedAt,
          data: entity.data,
          edgeSks: newEdgeSks,
          gsi1pk: `${pk}#T#${entity.type}`,
          gsi1sk: entity.updatedAt,
        },
      },
    });
    for (const e of edges) {
      writes.push({
        PutRequest: {
          Item: { pk, sk: e.sk, type: 'edge', updatedAt: e.updatedAt, data: e.data },
        },
      });
    }
    for (const batch of chunk(writes, 25)) {
      await this.batchWriteWithRetry(batch);
    }
    return true;
  }

  private async batchWriteWithRetry(batch: object[]): Promise<void> {
    let request: Record<string, object[]> = { [this.table]: batch };
    for (let attempt = 0; attempt < 5; attempt++) {
      const out = await this.doc.send(new BatchWriteCommand({ RequestItems: request as never }));
      const unprocessed = out.UnprocessedItems?.[this.table];
      if (!unprocessed || unprocessed.length === 0) return;
      request = { [this.table]: unprocessed as object[] };
      await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
    }
    throw new Error('DynamoDB batch write: unprocessed items after retries');
  }

  async deleteEntity(projectId: string, sk: string): Promise<void> {
    const pk = this.pk(projectId);
    const existing = await this.doc.send(new GetCommand({ TableName: this.table, Key: { pk, sk } }));
    const edgeSks = (existing.Item?.['edgeSks'] as string[] | undefined) ?? [];
    const writes = [sk, ...edgeSks].map((s) => ({ DeleteRequest: { Key: { pk, sk: s } } }));
    for (const batch of chunk(writes, 25)) {
      await this.batchWriteWithRetry(batch);
    }
  }

  async getBySk(projectId: string, sk: string): Promise<StoredItem | null> {
    const out = await this.doc.send(
      new GetCommand({ TableName: this.table, Key: { pk: this.pk(projectId), sk } }),
    );
    return out.Item ? itemFrom(out.Item) : null;
  }

  async listByType(projectId: string, type: EntityType, opts: ListOptions = {}): Promise<Page<StoredItem>> {
    const limit = opts.limit ?? 30;
    const filters: string[] = [];
    const values: Record<string, unknown> = {
      ':g': `${this.pk(projectId)}#T#${type}`,
    };
    const names: Record<string, string> = {};
    if (opts.state) {
      filters.push('#state = :state');
      names['#state'] = 'state';
      values[':state'] = opts.state;
    }
    if (opts.repo) {
      filters.push('repo = :repo');
      values[':repo'] = opts.repo;
    }
    let keyCond = 'gsi1pk = :g';
    if (opts.updatedSince) {
      keyCond += ' AND gsi1sk >= :since';
      values[':since'] = opts.updatedSince;
    }

    // Accumulate limit+1 matches so pagination is exact under filtering; the
    // cursor is the keyset of the last returned item, which never skips.
    const matched: Array<{ item: StoredItem; raw: Record<string, unknown> }> = [];
    let startKey = decodeCursor<Record<string, unknown>>(opts.cursor);
    let pages = 0;
    while (matched.length <= limit && pages < MAX_FILTER_PAGES) {
      const out = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          IndexName: GSI1,
          KeyConditionExpression: keyCond,
          FilterExpression: filters.length ? filters.join(' AND ') : undefined,
          ExpressionAttributeValues: values as never,
          ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
          ScanIndexForward: false,
          Limit: Math.max(limit * 2, 50),
          ExclusiveStartKey: startKey as never,
        }),
      );
      for (const raw of out.Items ?? []) {
        matched.push({ item: itemFrom(raw), raw });
      }
      pages++;
      startKey = out.LastEvaluatedKey as Record<string, unknown> | undefined;
      if (!startKey) break;
    }
    const hasMore = matched.length > limit || startKey !== undefined;
    const slice = matched.slice(0, limit);
    const last = slice[slice.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeCursor({
            pk: last.raw['pk'],
            sk: last.raw['sk'],
            gsi1pk: last.raw['gsi1pk'],
            gsi1sk: last.raw['gsi1sk'],
          })
        : undefined;
    return { items: slice.map((m) => m.item), nextCursor };
  }

  async listBySkPrefix(projectId: string, prefix: string, opts: PrefixOptions = {}): Promise<Page<StoredItem>> {
    const limit = opts.limit ?? 30;
    const out = await this.doc.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        ExpressionAttributeValues: { ':pk': this.pk(projectId), ':prefix': prefix } as never,
        ScanIndexForward: !opts.descending,
        Limit: limit,
        ExclusiveStartKey: decodeCursor<Record<string, unknown>>(opts.cursor) as never,
      }),
    );
    return {
      items: (out.Items ?? []).map(itemFrom),
      nextCursor: out.LastEvaluatedKey ? encodeCursor(out.LastEvaluatedKey) : undefined,
    };
  }

  async recordDelivery(guid: string, ttlSeconds: number): Promise<boolean> {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: {
            pk: `DELIVERY#${guid}`,
            sk: 'DELIVERY',
            type: 'delivery',
            receivedAt: new Date().toISOString(),
            expiresAt: epochSeconds() + ttlSeconds,
          },
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
      return true;
    } catch (err) {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  }

  async putEvent(projectId: string, ev: EventRecord, ttlSeconds: number): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: {
          pk: this.pk(projectId),
          sk: `EVENT#${ev.receivedAt}#${ev.guid}`,
          type: 'event',
          updatedAt: ev.receivedAt,
          data: ev as unknown as Record<string, unknown>,
          expiresAt: epochSeconds() + ttlSeconds,
        },
      }),
    );
  }

  async listEvents(projectId: string, opts: PrefixOptions = {}): Promise<Page<EventRecord>> {
    const page = await this.listBySkPrefix(projectId, 'EVENT#', { ...opts, descending: true });
    return {
      items: page.items.map((i) => i.data as unknown as EventRecord),
      nextCursor: page.nextCursor,
    };
  }

  async getMeta(projectId: string, key: string): Promise<unknown | null> {
    const item = await this.getBySk(projectId, `META#${key}`);
    return item ? item.data : null;
  }

  async setMeta(projectId: string, key: string, value: unknown): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.table,
        Item: {
          pk: this.pk(projectId),
          sk: `META#${key}`,
          type: 'meta',
          updatedAt: new Date().toISOString(),
          data: value,
        },
      }),
    );
  }
}

function itemFrom(raw: Record<string, unknown>): StoredItem {
  return {
    sk: raw['sk'] as string,
    type: raw['type'] as string,
    state: raw['state'] as string | undefined,
    repo: raw['repo'] as string | undefined,
    updatedAt: (raw['updatedAt'] ?? raw['receivedAt'] ?? '') as string,
    data: (raw['data'] ?? {}) as Record<string, unknown>,
    edgeSks: raw['edgeSks'] as string[] | undefined,
  };
}
