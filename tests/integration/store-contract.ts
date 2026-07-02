import { expect, it } from 'vitest';
import type { Store } from '../../src/core/store.js';
import type { Entity } from '../../src/core/types.js';
import { deriveEdges } from '../../src/core/edges.js';

/**
 * Behavioral contract every Store adapter must satisfy. Run inside a
 * describe() with a factory returning a fresh, initialized store.
 */
export function storeContract(makeStore: () => Promise<Store>) {
  const issue = (num: number, updatedAt: string, assignees: string[], state = 'open'): Entity => ({
    type: 'issue',
    id: `acme/api#${num}`,
    repo: 'acme/api',
    state,
    updatedAt,
    data: { number: num, title: `Issue ${num}`, state, labels: ['bug'], assignees, author: 'carol' },
  });

  const upsert = (store: Store, e: Entity) => store.upsertEntity('p1', e, deriveEdges(e));

  it('applies newer writes and rejects stale ones (LWW)', async () => {
    const store = await makeStore();
    expect(await upsert(store, issue(1, '2026-01-02T00:00:00Z', ['alice']))).toBe(true);
    expect(await upsert(store, issue(1, '2026-01-01T00:00:00Z', ['bob']))).toBe(false);
    const item = await store.getBySk('p1', 'ISSUE#acme/api#00000001');
    expect((item!.data as { assignees: string[] }).assignees).toEqual(['alice']);
    // Equal timestamp applies (ties resolve to the latest delivery)
    expect(await upsert(store, issue(1, '2026-01-02T00:00:00Z', ['dave']))).toBe(true);
  });

  it('reconciles edges on reassignment', async () => {
    const store = await makeStore();
    await upsert(store, issue(2, '2026-01-01T00:00:00Z', ['alice']));
    await upsert(store, issue(2, '2026-01-02T00:00:00Z', ['bob']));
    const alice = await store.listBySkPrefix('p1', 'EDGE#USER#alice#assignee#');
    const bob = await store.listBySkPrefix('p1', 'EDGE#USER#bob#assignee#');
    expect(alice.items).toHaveLength(0);
    expect(bob.items).toHaveLength(1);
  });

  it('removes the entity and its edges on delete', async () => {
    const store = await makeStore();
    await upsert(store, issue(3, '2026-01-01T00:00:00Z', ['alice']));
    await store.deleteEntity('p1', 'ISSUE#acme/api#00000003');
    expect(await store.getBySk('p1', 'ISSUE#acme/api#00000003')).toBeNull();
    expect((await store.listBySkPrefix('p1', 'EDGE#USER#alice#')).items).toHaveLength(0);
  });

  it('lists by type, newest first, with state filter and pagination', async () => {
    const store = await makeStore();
    for (let i = 1; i <= 7; i++) {
      await upsert(store, issue(i, `2026-01-0${i}T00:00:00Z`, [], i % 2 ? 'open' : 'closed'));
    }
    const first = await store.listByType('p1', 'issue', { limit: 3 });
    expect(first.items.map((i) => (i.data as { number: number }).number)).toEqual([7, 6, 5]);
    expect(first.nextCursor).toBeDefined();
    const second = await store.listByType('p1', 'issue', { limit: 3, cursor: first.nextCursor });
    expect(second.items.map((i) => (i.data as { number: number }).number)).toEqual([4, 3, 2]);

    const open = await store.listByType('p1', 'issue', { state: 'open', limit: 10 });
    expect(open.items.every((i) => i.state === 'open')).toBe(true);
    expect(open.items).toHaveLength(4);

    const since = await store.listByType('p1', 'issue', { updatedSince: '2026-01-06T00:00:00Z', limit: 10 });
    expect(since.items).toHaveLength(2);
  });

  it('scopes everything to the project namespace', async () => {
    const store = await makeStore();
    await upsert(store, issue(4, '2026-01-01T00:00:00Z', []));
    expect((await store.listByType('p2', 'issue', { limit: 10 })).items).toHaveLength(0);
    expect(await store.getBySk('p2', 'ISSUE#acme/api#00000004')).toBeNull();
  });

  it('deduplicates delivery guids', async () => {
    const store = await makeStore();
    expect(await store.recordDelivery('guid-a', 3600)).toBe(true);
    expect(await store.recordDelivery('guid-a', 3600)).toBe(false);
    expect(await store.recordDelivery('guid-b', 3600)).toBe(true);
  });

  it('stores and lists events newest first', async () => {
    const store = await makeStore();
    for (const [n, at] of [
      ['1', '2026-01-01T00:00:00Z'],
      ['2', '2026-01-02T00:00:00Z'],
    ] as const) {
      await store.putEvent(
        'p1',
        { guid: `g${n}`, event: 'issues', action: 'opened', receivedAt: at, summary: [] },
        3600,
      );
    }
    const events = await store.listEvents('p1', { limit: 10 });
    expect(events.items.map((e) => e.guid)).toEqual(['g2', 'g1']);
  });

  it('meta roundtrips arbitrary values', async () => {
    const store = await makeStore();
    expect(await store.getMeta('p1', 'backfill:acme/api')).toBeNull();
    await store.setMeta('p1', 'backfill:acme/api', { done: true, n: 3 });
    expect(await store.getMeta('p1', 'backfill:acme/api')).toEqual({ done: true, n: 3 });
  });
}
