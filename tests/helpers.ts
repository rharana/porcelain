import { createHmac } from 'node:crypto';
import { hashApiKey } from '../src/core/auth.js';
import { parseConfig, type PorcelainConfig } from '../src/core/config.js';
import type { IngestDeps } from '../src/core/ingest.js';
import { handleWebhookDelivery } from '../src/core/ingest.js';
import { nullLogger } from '../src/core/log.js';
import { MemoryBlobStore } from '../src/stores/blob.js';
import { MemoryStore } from '../src/stores/memory.js';

export const TEST_SECRET = 'testsecret';
export const TEST_KEY = 'pcl_test-key-000000000000000';
export const SCOPED_KEY = 'pcl_scoped-key-0000000000000';

export function testConfig(overrides: Record<string, unknown> = {}): PorcelainConfig {
  return parseConfig({
    webhook: { secretRef: `literal:${TEST_SECRET}` },
    projects: [
      {
        id: 'acme',
        name: 'Acme Platform',
        repos: ['acme/api'],
        projectsV2: [{ owner: 'acme', number: 5 }],
      },
      { id: 'other', name: 'Other', repos: ['other/repo'] },
    ],
    apiKeys: [
      { id: 'test', hash: hashApiKey(TEST_KEY), projects: ['*'] },
      { id: 'scoped', hash: hashApiKey(SCOPED_KEY), projects: ['other'] },
    ],
    ...overrides,
  });
}

export function testDeps(overrides: Partial<IngestDeps> = {}): IngestDeps {
  return {
    config: testConfig(),
    store: new MemoryStore(),
    blobs: new MemoryBlobStore(),
    log: nullLogger,
    fetchImpl: fakeImageFetch(),
    ...overrides,
  };
}

export function sign(body: Buffer | string, secret = TEST_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

let guidCounter = 0;

/** Deliver a webhook payload through the full ingest pipeline, signed. */
export async function deliver(
  deps: IngestDeps,
  event: string,
  payload: unknown,
  opts: { guid?: string; secret?: string; signature?: string } = {},
) {
  const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
  return handleWebhookDelivery(
    {
      headers: {
        'x-github-event': event,
        'x-github-delivery': opts.guid ?? `guid-${++guidCounter}`,
        'x-hub-signature-256': opts.signature ?? sign(rawBody, opts.secret ?? TEST_SECRET),
      },
      rawBody,
    },
    deps,
  );
}

/** A fetch stub that serves a tiny PNG for any URL. */
export function fakeImageFetch(bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])): typeof fetch {
  return (async () =>
    new Response(bytes, { status: 200, headers: { 'content-type': 'image/png' } })) as typeof fetch;
}

export function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}
