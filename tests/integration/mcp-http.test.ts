import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import issueOpened from '../fixtures/issues.opened.json';
import prOpened from '../fixtures/pull_request.opened.json';
import { clone, deliver, testDeps, TEST_KEY, SCOPED_KEY } from '../helpers.js';
import { createHttpServer } from '../../src/entry/serve.js';
import { sign } from '../helpers.js';

/**
 * Full self-hosted loop over real HTTP: signed webhook in, MCP tools out.
 * This exercises exactly what a deployed agent exercises.
 */

const deps = testDeps();
const server = createHttpServer(deps);
let base = '';
let rpcId = 0;

async function rpc(method: string, params: unknown, key: string | null = TEST_KEY) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (key) headers['authorization'] = `Bearer ${key}`;
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  return { status: res.status, body: res.status === 401 ? await res.json() : await res.json() };
}

function toolResult(body: any): any {
  expect(body.error).toBeUndefined();
  return body.result;
}

function toolJson(body: any): any {
  const result = toolResult(body);
  expect(result.isError).not.toBe(true);
  return JSON.parse(result.content[0].text);
}

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await deliver(deps, 'issues', clone(issueOpened));
  await deliver(deps, 'pull_request', clone(prOpened));
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('self-hosted HTTP endpoints', () => {
  it('serves health checks', async () => {
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
  });

  it('accepts signed webhooks over HTTP', async () => {
    const payload = clone(issueOpened);
    payload.issue.number = 43;
    payload.issue.title = 'Another issue';
    const rawBody = JSON.stringify(payload);
    const res = await fetch(`${base}/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issues',
        'x-github-delivery': 'http-guid-1',
        'x-hub-signature-256': sign(rawBody),
      },
      body: rawBody,
    });
    expect(res.status).toBe(200);
  });

  it('rejects MCP requests without a valid key', async () => {
    const noKey = await rpc('tools/list', {}, null);
    expect(noKey.status).toBe(401);
    const badKey = await rpc('tools/list', {}, 'pcl_invalid');
    expect(badKey.status).toBe(401);
  });

  it('initializes and lists tools', async () => {
    const init = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '0' },
    });
    expect(init.status).toBe(200);
    expect(toolResult(init.body).serverInfo.name).toBe('porcelain');

    const tools = await rpc('tools/list', {});
    const names = toolResult(tools.body).tools.map((t: { name: string }) => t.name);
    for (const expected of [
      'list_projects',
      'get_project',
      'list_issues',
      'get_issue',
      'list_pull_requests',
      'get_pull_request',
      'list_tasks',
      'get_task',
      'list_users',
      'get_user',
      'who_is_working_on',
      'search',
      'get_project_snapshot',
      'list_attachments',
      'get_image',
      'list_events',
    ]) {
      expect(names).toContain(expected);
    }
  });

  it('answers the core tool surface', async () => {
    const projects = toolJson((await rpc('tools/call', { name: 'list_projects', arguments: {} })).body);
    expect(projects.map((p: { id: string }) => p.id)).toEqual(['acme', 'other']);

    const issues = toolJson(
      (await rpc('tools/call', { name: 'list_issues', arguments: { project_id: 'acme' } })).body,
    );
    expect(issues.items.length).toBeGreaterThanOrEqual(1);

    const issue = toolJson(
      (
        await rpc('tools/call', {
          name: 'get_issue',
          arguments: { project_id: 'acme', repo: 'acme/api', number: 42 },
        })
      ).body,
    );
    expect(issue.title).toContain('Safari');
    expect(issue.linkedPullRequests).toHaveLength(1);

    const user = toolJson(
      (await rpc('tools/call', { name: 'get_user', arguments: { project_id: 'acme', login: 'alice' } })).body,
    );
    expect(user.assignedIssues.length).toBeGreaterThanOrEqual(1);
    expect(user.openPullRequests).toHaveLength(1);

    const who = toolJson(
      (
        await rpc('tools/call', {
          name: 'who_is_working_on',
          arguments: { project_id: 'acme', topic: 'bug' },
        })
      ).body,
    );
    expect(who.workers[0].user).toBe('alice');

    const snapshot = toolJson(
      (await rpc('tools/call', { name: 'get_project_snapshot', arguments: { project_id: 'acme' } })).body,
    );
    expect(snapshot.issues.open).toBeGreaterThanOrEqual(1);
    expect(snapshot.pullRequests.open).toBe(1);
  });

  it('serves mirrored images as MCP image content', async () => {
    const attachments = toolJson(
      (await rpc('tools/call', { name: 'list_attachments', arguments: { project_id: 'acme' } })).body,
    );
    expect(attachments.length).toBeGreaterThanOrEqual(1);
    const image = toolResult(
      (
        await rpc('tools/call', {
          name: 'get_image',
          arguments: { project_id: 'acme', attachment_id: attachments[0].id },
        })
      ).body,
    );
    expect(image.content[0].type).toBe('image');
    expect(image.content[0].mimeType).toBe('image/png');
    expect(image.content[0].data.length).toBeGreaterThan(0);
  });

  it('hides out-of-scope projects from scoped keys', async () => {
    const listed = toolJson((await rpc('tools/call', { name: 'list_projects', arguments: {} }, SCOPED_KEY)).body);
    expect(listed.map((p: { id: string }) => p.id)).toEqual(['other']);

    const denied = toolResult(
      (await rpc('tools/call', { name: 'list_issues', arguments: { project_id: 'acme' }, }, SCOPED_KEY)).body,
    );
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toContain('unknown project');
  });

  it('answers 405 on GET /mcp (stateless mode)', async () => {
    const res = await fetch(`${base}/mcp`, {
      method: 'GET',
      headers: { authorization: `Bearer ${TEST_KEY}` },
    });
    expect(res.status).toBe(405);
  });
});
