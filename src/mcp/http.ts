import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

/**
 * Stateless Streamable HTTP handling shared by the Lambda handler and the
 * self-hosted server: each POST gets a fresh server instance, the JSON-RPC
 * messages in the body are executed, and the responses are returned as a
 * single application/json body (the spec's JSON response mode). No session
 * is issued; GET/DELETE answer 405 because no standalone SSE stream exists.
 */

export interface McpHttpRequest {
  method: string;
  bodyText: string;
}

export interface McpHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

const JSON_HEADERS = { 'content-type': 'application/json' };
const REQUEST_TIMEOUT_MS = 30_000;

class CollectingTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private expected = 0;
  private responses: JSONRPCMessage[] = [];
  private resolve?: (v: JSONRPCMessage[]) => void;

  async start(): Promise<void> {}

  async send(message: JSONRPCMessage): Promise<void> {
    // Only request responses count toward completion; server-initiated
    // notifications (logging, progress) have nowhere to stream in JSON mode.
    if ('id' in message && ('result' in message || 'error' in message)) {
      this.responses.push(message);
      if (this.responses.length >= this.expected) this.resolve?.(this.responses);
    }
  }

  async close(): Promise<void> {
    this.onclose?.();
  }

  collect(expected: number): Promise<JSONRPCMessage[]> {
    this.expected = expected;
    return new Promise((resolve) => {
      this.resolve = resolve;
      if (this.responses.length >= expected) resolve(this.responses);
    });
  }
}

export async function handleMcpHttpRequest(
  req: McpHttpRequest,
  buildServer: () => McpServer | Promise<McpServer>,
): Promise<McpHttpResponse> {
  if (req.method === 'GET' || req.method === 'DELETE') {
    return {
      status: 405,
      headers: { ...JSON_HEADERS, allow: 'POST' },
      body: JSON.stringify(rpcError(null, -32000, 'Method not allowed: stateless server, POST only')),
    };
  }
  if (req.method !== 'POST') {
    return { status: 405, headers: { ...JSON_HEADERS, allow: 'POST' }, body: '' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(req.bodyText);
  } catch {
    return {
      status: 400,
      headers: JSON_HEADERS,
      body: JSON.stringify(rpcError(null, -32700, 'Parse error')),
    };
  }
  const isBatch = Array.isArray(parsed);
  const messages = (isBatch ? parsed : [parsed]) as JSONRPCMessage[];
  const requestCount = messages.filter((m) => 'method' in m && 'id' in m).length;

  const server = await buildServer();
  const transport = new CollectingTransport();
  await server.connect(transport);

  try {
    for (const message of messages) {
      transport.onmessage?.(message);
    }
    if (requestCount === 0) {
      // Notifications only: accepted, nothing to return.
      return { status: 202, headers: JSON_HEADERS, body: '' };
    }
    const responses = await Promise.race([
      transport.collect(requestCount),
      timeout(REQUEST_TIMEOUT_MS),
    ]);
    if (responses === undefined) {
      return {
        status: 500,
        headers: JSON_HEADERS,
        body: JSON.stringify(rpcError(null, -32001, 'Request timed out')),
      };
    }
    const body = isBatch || responses.length > 1 ? responses : responses[0];
    return { status: 200, headers: JSON_HEADERS, body: JSON.stringify(body) };
  } finally {
    await server.close().catch(() => {});
  }
}

function timeout(ms: number): Promise<undefined> {
  return new Promise((resolve) => setTimeout(() => resolve(undefined), ms));
}

function rpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}
