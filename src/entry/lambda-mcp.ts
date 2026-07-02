import { authenticate } from '../core/auth.js';
import type { IngestDeps } from '../core/ingest.js';
import { handleMcpHttpRequest } from '../mcp/http.js';
import { buildMcpServer } from '../mcp/server.js';
import { buildRuntime } from './runtime.js';

/** MCP Lambda behind a Function URL: stateless Streamable HTTP, read-only. */

interface FunctionUrlEvent {
  requestContext?: { http?: { method?: string } };
  headers?: Record<string, string>;
  body?: string;
  isBase64Encoded?: boolean;
}

let depsPromise: Promise<IngestDeps> | undefined;

function deps(): Promise<IngestDeps> {
  depsPromise ??= buildRuntime();
  return depsPromise;
}

export async function handler(event: FunctionUrlEvent) {
  const d = await deps();
  const headers: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(event.headers ?? {})) headers[k.toLowerCase()] = v;

  const auth = authenticate(headers, d.config);
  if (!auth) {
    return {
      statusCode: 401,
      headers: {
        'content-type': 'application/json',
        'www-authenticate': 'Bearer realm="porcelain"',
      },
      body: JSON.stringify({ error: 'invalid or missing API key' }),
    };
  }

  const bodyText = event.isBase64Encoded
    ? Buffer.from(event.body ?? '', 'base64').toString('utf8')
    : (event.body ?? '');

  const out = await handleMcpHttpRequest(
    { method: event.requestContext?.http?.method ?? 'POST', bodyText },
    () => buildMcpServer({ config: d.config, store: d.store, blobs: d.blobs, auth }),
  );
  return { statusCode: out.status, headers: out.headers, body: out.body };
}
