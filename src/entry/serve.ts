import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { authenticate } from '../core/auth.js';
import { handleWebhookDelivery, type IngestDeps } from '../core/ingest.js';
import { handleMcpHttpRequest } from '../mcp/http.js';
import { buildMcpServer } from '../mcp/server.js';
import { buildRuntime } from './runtime.js';

/**
 * Self-hosted entrypoint: one process serving the webhook endpoint and the
 * stateless MCP endpoint. No AWS anywhere on this path.
 */

const MAX_BODY = 25 * 1024 * 1024;

export function createHttpServer(deps: IngestDeps) {
  return createServer(async (req, res) => {
    try {
      await route(req, res, deps);
    } catch (err) {
      deps.log.error('unhandled request error', { error: String(err), url: req.url });
      respond(res, 500, { error: 'internal error' });
    }
  });
}

async function route(req: IncomingMessage, res: ServerResponse, deps: IngestDeps): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname.replace(/\/$/, '') || '/';

  if (req.method === 'GET' && path === '/healthz') {
    respond(res, 200, { ok: true });
    return;
  }

  if (path === '/webhook') {
    if (req.method !== 'POST') {
      respond(res, 405, { error: 'POST only' });
      return;
    }
    const body = await readBody(req);
    if (body === null) {
      respond(res, 413, { error: 'payload too large' });
      return;
    }
    const result = await handleWebhookDelivery(
      { headers: lowerHeaders(req), rawBody: body },
      deps,
    );
    respond(res, result.status, result.body);
    return;
  }

  if (path === '/mcp') {
    const headers = lowerHeaders(req);
    const auth = authenticate(headers, deps.config);
    if (!auth) {
      res.writeHead(401, {
        'content-type': 'application/json',
        'www-authenticate': 'Bearer realm="porcelain"',
      });
      res.end(JSON.stringify({ error: 'invalid or missing API key' }));
      return;
    }
    const body = await readBody(req);
    if (body === null) {
      respond(res, 413, { error: 'payload too large' });
      return;
    }
    const out = await handleMcpHttpRequest(
      { method: req.method ?? 'POST', bodyText: body.toString('utf8') },
      () => buildMcpServer({ config: deps.config, store: deps.store, blobs: deps.blobs, auth }),
    );
    res.writeHead(out.status, out.headers);
    res.end(out.body);
    return;
  }

  respond(res, 404, { error: 'not found' });
}

function lowerHeaders(req: IncomingMessage): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    out[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
  }
  return out;
}

function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        req.destroy();
        resolve(null);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function respond(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export async function main(): Promise<void> {
  const deps = await buildRuntime();
  const port = Number(process.env['PORT'] ?? 8737);
  const server = createHttpServer(deps);
  server.listen(port, () => {
    deps.log.info('listening', { port, endpoints: ['/webhook', '/mcp', '/healthz'] });
  });
  const shutdown = () => {
    deps.log.info('shutting down');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop()!)) {
  main().catch((err) => {
    console.error(String(err));
    process.exit(1);
  });
}
