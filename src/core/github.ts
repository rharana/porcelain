import { createSign } from 'node:crypto';
import type { PorcelainConfig } from './config.js';
import { resolveSecretRef } from './secrets.js';
import type { TaskData } from './types.js';

/**
 * Thin GitHub client over fetch: REST with Link pagination, GraphQL, and
 * both auth modes (PAT, GitHub App installation tokens signed with the
 * built-in crypto module). No SDK dependency keeps cold starts small.
 */

export type GitHubAuthConfig =
  | { kind: 'pat'; token: string }
  | { kind: 'app'; appId: string; installationId?: string; privateKey: string }
  | { kind: 'none' };

export interface GitHubClientOptions {
  apiBase?: string;
  auth: GitHubAuthConfig;
  fetchImpl?: typeof fetch;
}

export async function githubClientFromConfig(
  config: PorcelainConfig,
  fetchImpl?: typeof fetch,
): Promise<GitHubClient | undefined> {
  const auth = config.github.auth;
  if (!auth) return undefined;
  if (auth.kind === 'pat') {
    return new GitHubClient({
      apiBase: config.github.apiBase,
      auth: { kind: 'pat', token: await resolveSecretRef(auth.tokenRef) },
      fetchImpl,
    });
  }
  return new GitHubClient({
    apiBase: config.github.apiBase,
    auth: {
      kind: 'app',
      appId: String(auth.appId),
      installationId: auth.installationId ? String(auth.installationId) : undefined,
      privateKey: await resolveSecretRef(auth.privateKeyRef),
    },
    fetchImpl,
  });
}

export class GitHubClient {
  private readonly apiBase: string;
  private readonly auth: GitHubAuthConfig;
  private readonly fetchImpl: typeof fetch;
  private installationToken?: { token: string; expiresAt: number };

  constructor(opts: GitHubClientOptions) {
    this.apiBase = (opts.apiBase ?? 'https://api.github.com').replace(/\/$/, '');
    this.auth = opts.auth;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async getToken(): Promise<string | null> {
    if (this.auth.kind === 'pat') return this.auth.token;
    if (this.auth.kind === 'none') return null;

    if (this.installationToken && this.installationToken.expiresAt > Date.now() + 5 * 60_000) {
      return this.installationToken.token;
    }
    const jwt = this.appJwt();
    let installationId = this.auth.installationId;
    if (!installationId) {
      const res = await this.raw('GET', '/app/installations', jwt);
      const list = (await res.json()) as Array<{ id: number }>;
      if (!list.length) throw new Error('GitHub App has no installations');
      installationId = String(list[0]!.id);
    }
    const res = await this.raw('POST', `/app/installations/${installationId}/access_tokens`, jwt);
    const body = (await res.json()) as { token: string; expires_at: string };
    this.installationToken = { token: body.token, expiresAt: new Date(body.expires_at).getTime() };
    return body.token;
  }

  private appJwt(): string {
    if (this.auth.kind !== 'app') throw new Error('not app auth');
    const now = Math.floor(Date.now() / 1000);
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: now - 60, exp: now + 540, iss: this.auth.appId })}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(this.auth.privateKey, 'base64url');
    return `${unsigned}.${signature}`;
  }

  private async raw(method: string, path: string, bearer: string | null): Promise<Response> {
    const url = path.startsWith('http') ? path : `${this.apiBase}${path}`;
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'porcelain-mirror',
    };
    if (bearer) headers['authorization'] = `Bearer ${bearer}`;
    const res = await this.fetchImpl(url, { method, headers });
    if (res.status === 403 || res.status === 429) {
      const reset = Number(res.headers.get('x-ratelimit-reset') ?? '0') * 1000;
      const wait = Math.min(Math.max(reset - Date.now(), 1000), 60_000);
      if (res.headers.get('x-ratelimit-remaining') === '0') {
        await new Promise((r) => setTimeout(r, wait));
        return this.raw(method, path, bearer);
      }
    }
    return res;
  }

  async rest<T = unknown>(path: string): Promise<T> {
    const res = await this.raw('GET', path, await this.getToken());
    if (!res.ok) throw new Error(`GitHub GET ${path} -> ${res.status}`);
    return (await res.json()) as T;
  }

  /** Yields pages (arrays) following the Link header, up to maxPages. */
  async *paginate<T = any>(path: string, maxPages: number): AsyncGenerator<T[]> {
    let url: string | null = `${this.apiBase}${path}${path.includes('?') ? '&' : '?'}per_page=100`;
    let pages = 0;
    while (url && pages < maxPages) {
      const res = await this.raw('GET', url, await this.getToken());
      if (!res.ok) throw new Error(`GitHub GET ${url} -> ${res.status}`);
      yield (await res.json()) as T[];
      pages++;
      url = nextLink(res.headers.get('link'));
    }
  }

  async graphql<T = any>(query: string, variables: Record<string, unknown>): Promise<T> {
    const token = await this.getToken();
    if (!token) throw new Error('GraphQL requires GitHub credentials');
    const res = await this.fetchImpl(`${this.apiBase}/graphql`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'user-agent': 'porcelain-mirror',
      },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error(`GitHub GraphQL -> ${res.status}`);
    const body = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
    // Partial data with errors is expected (e.g. org/user dual queries);
    // only a fully null response is fatal.
    if (body.data == null) {
      throw new Error(`GitHub GraphQL: ${body.errors?.[0]?.message ?? 'no data'}`);
    }
    return body.data;
  }

  /** Fetch title/status/assignees for one Projects v2 item (webhook enrichment). */
  async enrichProjectV2Item(nodeId: string): Promise<Partial<TaskData> | null> {
    const data = await this.graphql<any>(PV2_ITEM_QUERY, { id: nodeId });
    const item = data?.node;
    if (!item) return null;
    return projectV2ItemToTask(item);
  }
}

function nextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(',')) {
    const m = /<([^>]+)>;\s*rel="next"/.exec(part.trim());
    if (m) return m[1] ?? null;
  }
  return null;
}

export const PV2_ITEM_FRAGMENT = `
  id
  isArchived
  updatedAt
  project { number title }
  content {
    __typename
    ... on Issue { number title state url repository { nameWithOwner } assignees(first: 10) { nodes { login } } }
    ... on PullRequest { number title state url repository { nameWithOwner } assignees(first: 10) { nodes { login } } }
    ... on DraftIssue { title }
  }
  fieldValues(first: 20) {
    nodes {
      __typename
      ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2FieldCommon { name } } }
      ... on ProjectV2ItemFieldTextValue { text field { ... on ProjectV2FieldCommon { name } } }
      ... on ProjectV2ItemFieldDateValue { date field { ... on ProjectV2FieldCommon { name } } }
      ... on ProjectV2ItemFieldNumberValue { number field { ... on ProjectV2FieldCommon { name } } }
      ... on ProjectV2ItemFieldUserValue { users(first: 10) { nodes { login } } field { ... on ProjectV2FieldCommon { name } } }
    }
  }
`;

const PV2_ITEM_QUERY = `
  query ($id: ID!) { node(id: $id) { ... on ProjectV2Item { ${PV2_ITEM_FRAGMENT} } } }
`;

/** Shared mapping from a GraphQL ProjectV2Item node to TaskData. */
export function projectV2ItemToTask(item: any): Partial<TaskData> {
  const fieldValues: Record<string, string> = {};
  let status: string | undefined;
  let fieldAssignees: string[] = [];
  for (const fv of item.fieldValues?.nodes ?? []) {
    const fname = fv?.field?.name;
    if (!fname) continue;
    const value = fv.name ?? fv.text ?? fv.date ?? (fv.number != null ? String(fv.number) : undefined);
    if (value !== undefined) fieldValues[fname] = String(value);
    if (fname.toLowerCase() === 'status' && fv.name) status = fv.name;
    if (fv.users?.nodes) fieldAssignees = fv.users.nodes.map((u: any) => u.login);
  }
  const content = item.content ?? {};
  const contentAssignees: string[] = content.assignees?.nodes?.map((u: any) => u.login) ?? [];
  const repo = content.repository?.nameWithOwner;
  return {
    title: content.title ?? fieldValues['Title'],
    status,
    assignees: contentAssignees.length ? contentAssignees : fieldAssignees,
    projectNumber: item.project?.number,
    projectTitle: item.project?.title,
    fieldValues,
    contentRef: repo && content.number ? `${content.__typename === 'PullRequest' ? 'pr' : 'issue'}:${repo}#${content.number}` : undefined,
    contentType: content.__typename,
    archived: !!item.isArchived,
    url: content.url,
  };
}
