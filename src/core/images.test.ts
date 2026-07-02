import { describe, expect, it } from 'vitest';
import { fakeImageFetch, testConfig } from '../../tests/helpers.js';
import { nullLogger } from './log.js';
import { extractImageRefs, mirrorImagesForEntity } from './images.js';
import { MemoryBlobStore } from '../stores/blob.js';
import { MemoryStore } from '../stores/memory.js';
import type { Entity } from './types.js';

describe('extractImageRefs', () => {
  it('finds markdown and html images, deduplicated', () => {
    const md = [
      'Intro ![shot](https://user-images.githubusercontent.com/1/a.png)',
      '<img src="https://user-images.githubusercontent.com/1/b.png" alt="x">',
      '![again](https://user-images.githubusercontent.com/1/a.png)',
      '[not an image](https://example.com/page)',
    ].join('\n');
    const refs = extractImageRefs(md);
    expect(refs.map((r) => r.url)).toEqual([
      'https://user-images.githubusercontent.com/1/a.png',
      'https://user-images.githubusercontent.com/1/b.png',
    ]);
    expect(refs[0]?.alt).toBe('shot');
  });
});

function issueWithBody(body: string): Entity {
  return {
    type: 'issue',
    id: 'acme/api#42',
    repo: 'acme/api',
    state: 'open',
    updatedAt: '2026-06-30T09:00:00Z',
    data: { number: 42, title: 't', body, state: 'open', labels: [], assignees: [] },
  };
}

describe('mirrorImagesForEntity', () => {
  it('mirrors allowed hosts and records the attachment', async () => {
    const store = new MemoryStore();
    const blobs = new MemoryBlobStore();
    const deps = { config: testConfig(), store, blobs, log: nullLogger, fetchImpl: fakeImageFetch() };
    const n = await mirrorImagesForEntity(
      'acme',
      issueWithBody('![a](https://user-images.githubusercontent.com/1/a.png)'),
      deps,
    );
    expect(n).toBe(1);
    const attachments = await store.listBySkPrefix('acme', 'ATTACH#acme/api#00000042#');
    expect(attachments.items).toHaveLength(1);
    const key = (attachments.items[0]!.data as { storedKey: string }).storedKey;
    expect(await blobs.exists(key)).toBe(true);
    // Pointer for get_image resolution by id alone
    const id = attachments.items[0]!.sk.split('#').pop()!;
    expect(await store.getMeta('acme', `attach:${id}`)).toMatchObject({ storedKey: key });
  });

  it('skips disallowed hosts', async () => {
    const store = new MemoryStore();
    const deps = {
      config: testConfig(),
      store,
      blobs: new MemoryBlobStore(),
      log: nullLogger,
      fetchImpl: fakeImageFetch(),
    };
    const n = await mirrorImagesForEntity('acme', issueWithBody('![x](https://evil.example/x.png)'), deps);
    expect(n).toBe(0);
  });

  it('skips non-image content types', async () => {
    const html: typeof fetch = (async () =>
      new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } })) as typeof fetch;
    const deps = {
      config: testConfig(),
      store: new MemoryStore(),
      blobs: new MemoryBlobStore(),
      log: nullLogger,
      fetchImpl: html,
    };
    const n = await mirrorImagesForEntity(
      'acme',
      issueWithBody('![x](https://user-images.githubusercontent.com/1/fake.png)'),
      deps,
    );
    expect(n).toBe(0);
  });

  it('enforces the size cap', async () => {
    const big = new Uint8Array(64);
    const config = testConfig({ images: { enabled: true, maxBytes: 16 } });
    const deps = {
      config,
      store: new MemoryStore(),
      blobs: new MemoryBlobStore(),
      log: nullLogger,
      fetchImpl: fakeImageFetch(big),
    };
    const n = await mirrorImagesForEntity(
      'acme',
      issueWithBody('![x](https://user-images.githubusercontent.com/1/big.png)'),
      deps,
    );
    expect(n).toBe(0);
  });

  it('is idempotent per source url', async () => {
    const store = new MemoryStore();
    const deps = {
      config: testConfig(),
      store,
      blobs: new MemoryBlobStore(),
      log: nullLogger,
      fetchImpl: fakeImageFetch(),
    };
    const entity = issueWithBody('![a](https://user-images.githubusercontent.com/1/a.png)');
    expect(await mirrorImagesForEntity('acme', entity, deps)).toBe(1);
    expect(await mirrorImagesForEntity('acme', entity, deps)).toBe(0);
  });
});
