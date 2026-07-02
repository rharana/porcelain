import type { IngestDeps } from '../core/ingest.js';
import { handleWebhookDelivery } from '../core/ingest.js';
import { backfillProject } from '../core/backfill.js';
import { buildRuntime } from './runtime.js';

/**
 * Ingest Lambda behind a Function URL. Also accepts direct invocations
 * ({"action":"backfill","projectId":"..."}) so backfill runs with this
 * function's write permissions without any extra infrastructure.
 */

interface FunctionUrlEvent {
  requestContext?: { http?: { method?: string; path?: string } };
  headers?: Record<string, string>;
  body?: string;
  isBase64Encoded?: boolean;
  action?: string;
  projectId?: string;
  repo?: string;
  force?: boolean;
}

let depsPromise: Promise<IngestDeps> | undefined;

function deps(): Promise<IngestDeps> {
  depsPromise ??= buildRuntime();
  return depsPromise;
}

export async function handler(event: FunctionUrlEvent) {
  const d = await deps();

  if (event.action === 'backfill') {
    if (!event.projectId) throw new Error('backfill invocation requires projectId');
    return backfillProject(event.projectId, d, { repo: event.repo, force: event.force });
  }

  const method = event.requestContext?.http?.method ?? 'POST';
  if (method !== 'POST') {
    return { statusCode: 405, headers: { allow: 'POST' }, body: '' };
  }
  const rawBody = Buffer.from(event.body ?? '', event.isBase64Encoded ? 'base64' : 'utf8');
  const headers: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(event.headers ?? {})) headers[k.toLowerCase()] = v;

  const result = await handleWebhookDelivery({ headers, rawBody }, d);
  return {
    statusCode: result.status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(result.body),
  };
}
