import type { PorcelainConfig } from './config.js';
import { getProject } from './config.js';
import type { Page, PrefixOptions, Store, StoredItem } from './store.js';
import type { EdgeData, EntityType, IssueData, PullRequestData, TaskData } from './types.js';
import { issueSk, padNum, prSk, slug } from './util.js';

/**
 * Read side used by the MCP tools. Every method is project-scoped and reads
 * either a recency listing (GSI1) or an edge partition; text search scans a
 * bounded window in memory (docs/04-mcp-surface.md, design notes).
 */

const SEARCH_SCAN_CAP = 500;
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;

export interface ListFilters {
  state?: string;
  repo?: string;
  label?: string;
  assignee?: string;
  author?: string;
  reviewer?: string;
  status?: string;
  updatedSince?: string;
  limit?: number;
  cursor?: string;
}

export class QueryService {
  constructor(
    private readonly store: Store,
    private readonly config: PorcelainConfig,
  ) {}

  projectOrThrow(projectId: string) {
    const p = getProject(this.config, projectId);
    if (!p) throw new UserFacingError(`unknown project "${projectId}"`);
    return p;
  }

  listProjects(visibleTo: (id: string) => boolean) {
    return this.config.projects
      .filter((p) => visibleTo(p.id))
      .map((p) => ({ id: p.id, name: p.name, repos: p.repos, boards: p.projectsV2 }));
  }

  async getProject(projectId: string) {
    const p = this.projectOrThrow(projectId);
    const [issues, prs, tasks, users] = await Promise.all([
      this.countByState(projectId, 'issue'),
      this.countByState(projectId, 'pull_request'),
      this.countByState(projectId, 'task'),
      this.store.listByType(projectId, 'user', { limit: MAX_LIMIT }),
    ]);
    return {
      id: p.id,
      name: p.name,
      repos: p.repos,
      boards: p.projectsV2,
      issues,
      pullRequests: prs,
      tasks,
      userCount: users.items.length + (users.nextCursor ? '+' : ''),
    };
  }

  async listIssues(projectId: string, f: ListFilters = {}) {
    this.projectOrThrow(projectId);
    if (f.assignee || f.label) {
      return this.listViaEdges(projectId, 'ISSUE', f, f.assignee ? `EDGE#USER#${f.assignee.toLowerCase()}#assignee#` : `EDGE#LABEL#${slug(f.label!)}#`);
    }
    const page = await this.store.listByType(projectId, 'issue', {
      state: normalizeStateFilter(f.state),
      repo: f.repo,
      updatedSince: f.updatedSince,
      limit: capLimit(f.limit),
      cursor: f.cursor,
    });
    return { items: page.items.map(issueSummary), nextCursor: page.nextCursor };
  }

  async getIssue(projectId: string, repo: string, number: number) {
    this.projectOrThrow(projectId);
    const item = await this.store.getBySk(projectId, issueSk(repo, number));
    if (!item) throw new UserFacingError(`issue ${repo}#${number} not found in project ${projectId}`);
    const prefixNum = `${repo}#${padNum(number)}`;
    const [comments, links, attachments] = await Promise.all([
      this.store.listBySkPrefix(projectId, `COMMENT#${prefixNum}#`, { limit: 100 }),
      this.store.listBySkPrefix(projectId, `EDGE#ISSUELINK#${prefixNum}#`, { limit: 50 }),
      this.store.listBySkPrefix(projectId, `ATTACH#${prefixNum}#`, { limit: 50 }),
    ]);
    return {
      ...(item.data as unknown as IssueData),
      repo,
      state: item.state,
      updatedAt: item.updatedAt,
      comments: comments.items.map((c) => c.data),
      linkedPullRequests: links.items.map((l) => edgeSummary(l.data as unknown as EdgeData)),
      attachments: attachments.items.map(attachmentSummary),
    };
  }

  async listPullRequests(projectId: string, f: ListFilters = {}) {
    this.projectOrThrow(projectId);
    if (f.assignee || f.label || f.author || f.reviewer) {
      const prefix = f.reviewer
        ? `EDGE#USER#${f.reviewer.toLowerCase()}#reviewer#`
        : f.author
          ? `EDGE#USER#${f.author.toLowerCase()}#author#`
          : f.assignee
            ? `EDGE#USER#${f.assignee.toLowerCase()}#assignee#`
            : `EDGE#LABEL#${slug(f.label!)}#`;
      return this.listViaEdges(projectId, 'PR', f, prefix);
    }
    const page = await this.store.listByType(projectId, 'pull_request', {
      state: normalizeStateFilter(f.state),
      repo: f.repo,
      updatedSince: f.updatedSince,
      limit: capLimit(f.limit),
      cursor: f.cursor,
    });
    return { items: page.items.map(prSummary), nextCursor: page.nextCursor };
  }

  async getPullRequest(projectId: string, repo: string, number: number) {
    this.projectOrThrow(projectId);
    const item = await this.store.getBySk(projectId, prSk(repo, number));
    if (!item) throw new UserFacingError(`pull request ${repo}#${number} not found in project ${projectId}`);
    const prefixNum = `${repo}#${padNum(number)}`;
    const [comments, attachments] = await Promise.all([
      this.store.listBySkPrefix(projectId, `COMMENT#${prefixNum}#`, { limit: 100 }),
      this.store.listBySkPrefix(projectId, `ATTACH#${prefixNum}#`, { limit: 50 }),
    ]);
    return {
      ...(item.data as unknown as PullRequestData),
      repo,
      state: item.state,
      updatedAt: item.updatedAt,
      comments: comments.items.map((c) => c.data),
      attachments: attachments.items.map(attachmentSummary),
    };
  }

  async listTasks(projectId: string, f: ListFilters = {}) {
    const project = this.projectOrThrow(projectId);
    const page = await this.store.listByType(projectId, 'task', {
      state: f.status ? slug(f.status) : undefined,
      limit: capLimit(f.limit),
      cursor: f.cursor,
    });
    let items = page.items.map(taskSummary);
    if (f.assignee) {
      const login = f.assignee.toLowerCase();
      items = items.filter((t) => t.assignees.some((a) => a.toLowerCase() === login));
    }
    // Fallback abstraction: projects without a board see open issues as tasks.
    if (items.length === 0 && !page.nextCursor && !f.cursor && (project.projectsV2.length === 0 || project.tasks.includeIssues)) {
      const issues = await this.listIssues(projectId, { state: 'open', assignee: f.assignee, limit: f.limit });
      return {
        items: issues.items.map((i) => {
          const number = i.number ?? Number(String(i.id ?? '').split('#').pop());
          return {
            id: `issue:${i.repo}#${number}`,
            title: i.title,
            status: i.state,
            assignees: 'assignees' in i ? (i.assignees ?? []) : f.assignee ? [f.assignee] : [],
            contentRef: `issue:${i.repo}#${number}`,
            source: 'issues' as const,
          };
        }),
        nextCursor: issues.nextCursor,
      };
    }
    return { items, nextCursor: page.nextCursor };
  }

  async getTask(projectId: string, taskId: string) {
    this.projectOrThrow(projectId);
    if (taskId.startsWith('issue:')) {
      const ref = taskId.slice('issue:'.length);
      const i = ref.lastIndexOf('#');
      return this.getIssue(projectId, ref.slice(0, i), Number(ref.slice(i + 1)));
    }
    const item = await this.store.getBySk(projectId, `TASK#${taskId}`);
    if (!item) throw new UserFacingError(`task ${taskId} not found in project ${projectId}`);
    return { id: taskId, state: item.state, updatedAt: item.updatedAt, ...(item.data as unknown as TaskData) };
  }

  async listUsers(projectId: string) {
    this.projectOrThrow(projectId);
    const page = await this.store.listByType(projectId, 'user', { limit: 200 });
    return page.items.map((u) => u.data);
  }

  async getUser(projectId: string, login: string) {
    this.projectOrThrow(projectId);
    const user = await this.store.getBySk(projectId, `USER#${login}`);
    const edges = await this.collectEdges(projectId, `EDGE#USER#${login.toLowerCase()}#`, 500);

    const open = (e: EdgeData) => e.state === 'open';
    const assigned = edges.filter((e) => e.rel === 'assignee');
    const authoredPrs = edges.filter((e) => e.rel === 'author' && e.type === 'pull_request');
    const reviewQueue = edges.filter((e) => e.rel === 'reviewer' && open(e));

    return {
      login,
      profile: user?.data ?? null,
      assignedIssues: assigned.filter((e) => e.type === 'issue' && open(e)).map(edgeSummary),
      assignedTasks: assigned.filter((e) => e.type === 'task' && e.state !== 'done' && e.state !== 'archived').map(edgeSummary),
      openPullRequests: authoredPrs.filter(open).map(edgeSummary),
      reviewQueue: reviewQueue.map((e) => ({ ...edgeSummary(e), review: e.reviewState })),
      reviewLoad: reviewQueue.filter((e) => e.reviewState === 'pending').length,
      totals: {
        assignedOpen: assigned.filter(open).length,
        authoredOpenPrs: authoredPrs.filter(open).length,
        pendingReviews: reviewQueue.filter((e) => e.reviewState === 'pending').length,
      },
    };
  }

  async whoIsWorkingOn(projectId: string, topic: string) {
    this.projectOrThrow(projectId);
    const byUser = new Map<string, { user: string; items: ReturnType<typeof edgeSummary>[] }>();
    const unassigned: ReturnType<typeof edgeSummary>[] = [];
    const seen = new Set<string>();

    const add = async (targetSk: string, summary: ReturnType<typeof edgeSummary>) => {
      if (seen.has(targetSk)) return;
      seen.add(targetSk);
      const item = await this.store.getBySk(projectId, targetSk);
      const assignees: string[] = ((item?.data as { assignees?: string[] })?.assignees ?? []).filter(Boolean);
      if (assignees.length === 0) {
        unassigned.push(summary);
        return;
      }
      for (const a of assignees) {
        const entry = byUser.get(a) ?? { user: a, items: [] };
        entry.items.push(summary);
        byUser.set(a, entry);
      }
    };

    // 1) Label match
    const labelEdges = await this.collectEdges(projectId, `EDGE#LABEL#${slug(topic)}#`, 100);
    for (const e of labelEdges) {
      if (e.state === 'open') await add(e.targetSk, edgeSummary(e));
    }
    // 2) Text match over open issues, PRs and tasks
    const matches = await this.scanText(projectId, topic, ['issue', 'pull_request', 'task'], 'open');
    for (const m of matches.slice(0, 50)) {
      await add(m.sk, {
        type: m.type as EntityType,
        id: String((m.data as { number?: number }).number ?? m.sk.split('#').pop()),
        repo: m.repo,
        number: (m.data as { number?: number }).number,
        title: (m.data as { title?: string }).title,
        state: m.state,
        updatedAt: m.updatedAt,
      });
    }

    return {
      topic,
      workers: [...byUser.values()].sort((a, b) => b.items.length - a.items.length),
      unassigned,
    };
  }

  async search(projectId: string, query: string, types?: string[]) {
    this.projectOrThrow(projectId);
    const scanTypes = (types?.length ? types : ['issue', 'pull_request', 'task', 'comment']) as EntityType[];
    const matches = await this.scanText(projectId, query, scanTypes);
    return matches.slice(0, 30).map((m) => ({
      type: m.type,
      sk: m.sk,
      repo: m.repo,
      state: m.state,
      title: (m.data as { title?: string }).title,
      snippet: snippetFor(m, query),
      updatedAt: m.updatedAt,
      score: m.score,
    }));
  }

  async getSnapshot(projectId: string) {
    const p = this.projectOrThrow(projectId);
    const [issues, prs, tasks] = await Promise.all([
      this.countByState(projectId, 'issue'),
      this.countByState(projectId, 'pull_request'),
      this.countByState(projectId, 'task'),
    ]);
    const recent: StoredItem[] = [];
    for (const t of ['issue', 'pull_request', 'task'] as EntityType[]) {
      const page = await this.store.listByType(projectId, t, { limit: 10 });
      recent.push(...page.items);
    }
    recent.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    const events = await this.store.listEvents(projectId, { limit: 10 });

    const activeUsers = new Set<string>();
    for (const r of recent.slice(0, 20)) {
      const d = r.data as { assignees?: string[]; author?: string };
      for (const a of d.assignees ?? []) activeUsers.add(a);
      if (d.author) activeUsers.add(d.author);
    }

    return {
      project: { id: p.id, name: p.name, repos: p.repos },
      issues,
      pullRequests: prs,
      tasks,
      recentlyUpdated: recent.slice(0, 10).map((r) => ({
        type: r.type,
        repo: r.repo,
        title: (r.data as { title?: string }).title,
        state: r.state,
        updatedAt: r.updatedAt,
      })),
      activeUsers: [...activeUsers].slice(0, 20),
      recentEvents: events.items.map((e) => ({
        event: e.event,
        action: e.action,
        repo: e.repo,
        receivedAt: e.receivedAt,
      })),
    };
  }

  async listAttachments(projectId: string, repo?: string, number?: number) {
    this.projectOrThrow(projectId);
    const prefix = repo && number != null ? `ATTACH#${repo}#${padNum(number)}#` : repo ? `ATTACH#${repo}#` : 'ATTACH#';
    const page = await this.store.listBySkPrefix(projectId, prefix, { limit: 100 });
    return page.items.map(attachmentSummary);
  }

  async getAttachmentPointer(projectId: string, attachmentIdHex: string) {
    this.projectOrThrow(projectId);
    const meta = (await this.store.getMeta(projectId, `attach:${attachmentIdHex}`)) as {
      storedKey: string;
      mimeType: string;
    } | null;
    if (!meta) throw new UserFacingError(`attachment ${attachmentIdHex} not found in project ${projectId}`);
    return meta;
  }

  async listEvents(projectId: string, opts: PrefixOptions = {}) {
    this.projectOrThrow(projectId);
    const page = await this.store.listEvents(projectId, { limit: capLimit(opts.limit), cursor: opts.cursor });
    return {
      items: page.items.map((e) => ({
        guid: e.guid,
        event: e.event,
        action: e.action,
        repo: e.repo,
        receivedAt: e.receivedAt,
        summary: e.summary,
      })),
      nextCursor: page.nextCursor,
    };
  }

  // -------------------------------------------------------------------------

  private async listViaEdges(
    projectId: string,
    typePrefix: 'ISSUE' | 'PR',
    f: ListFilters,
    edgePrefix: string,
  ) {
    const edges = await this.collectEdges(projectId, edgePrefix, 300);
    const wantState = normalizeStateFilter(f.state);
    let items = edges.filter((e) => e.targetSk.startsWith(`${typePrefix}#`));
    if (wantState) items = items.filter((e) => e.state === wantState);
    if (f.repo) items = items.filter((e) => e.repo === f.repo);
    items.sort((a, b) => ((a.updatedAt ?? '') < (b.updatedAt ?? '') ? 1 : -1));
    return { items: items.slice(0, capLimit(f.limit)).map(edgeSummary), nextCursor: undefined };
  }

  private async collectEdges(projectId: string, prefix: string, cap: number): Promise<EdgeData[]> {
    const out: EdgeData[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.store.listBySkPrefix(projectId, prefix, { limit: 100, cursor });
      out.push(...page.items.map((i) => i.data as unknown as EdgeData));
      cursor = page.nextCursor;
    } while (cursor && out.length < cap);
    return out;
  }

  private async countByState(projectId: string, type: EntityType): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    let cursor: string | undefined;
    let scanned = 0;
    do {
      const page = await this.store.listByType(projectId, type, { limit: 100, cursor });
      for (const item of page.items) {
        const s = item.state ?? 'unknown';
        counts[s] = (counts[s] ?? 0) + 1;
      }
      scanned += page.items.length;
      cursor = page.nextCursor;
    } while (cursor && scanned < 2000);
    if (cursor) counts['(truncated)'] = 1;
    return counts;
  }

  private async scanText(
    projectId: string,
    query: string,
    types: EntityType[],
    state?: string,
  ): Promise<Array<StoredItem & { score: number }>> {
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return [];
    const results: Array<StoredItem & { score: number }> = [];
    for (const type of types) {
      let cursor: string | undefined;
      let scanned = 0;
      do {
        const page = await this.store.listByType(projectId, type, { state, limit: 100, cursor });
        for (const item of page.items) {
          const d = item.data as { title?: string; body?: string; labels?: string[] };
          const title = (d.title ?? '').toLowerCase();
          const body = (d.body ?? '').toLowerCase();
          const labels = (d.labels ?? []).join(' ').toLowerCase();
          let score = 0;
          for (const t of tokens) {
            if (title.includes(t)) score += 3;
            if (labels.includes(t)) score += 2;
            if (body.includes(t)) score += 1;
          }
          if (score > 0) results.push({ ...item, score });
        }
        scanned += page.items.length;
        cursor = page.nextCursor;
      } while (cursor && scanned < SEARCH_SCAN_CAP);
    }
    return results.sort((a, b) => b.score - a.score);
  }
}

export class UserFacingError extends Error {}

function capLimit(limit?: number): number {
  return Math.min(Math.max(limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
}

function normalizeStateFilter(state?: string): string | undefined {
  if (!state || state === 'all') return undefined;
  return state;
}

function issueSummary(item: StoredItem) {
  const d = item.data as unknown as IssueData;
  return {
    id: `${item.repo}#${d.number}`,
    repo: item.repo,
    number: d.number,
    title: d.title,
    state: item.state,
    labels: d.labels,
    assignees: d.assignees,
    author: d.author,
    milestone: d.milestone,
    commentCount: d.commentCount,
    updatedAt: item.updatedAt,
    url: d.htmlUrl,
  };
}

function prSummary(item: StoredItem) {
  const d = item.data as unknown as PullRequestData;
  return {
    id: `${item.repo}#${d.number}`,
    repo: item.repo,
    number: d.number,
    title: d.title,
    state: item.state,
    draft: d.draft,
    author: d.author,
    assignees: d.assignees,
    requestedReviewers: d.requestedReviewers,
    reviews: d.reviews,
    checksRollup: d.checksRollup,
    labels: d.labels,
    linkedIssues: d.linkedIssues,
    updatedAt: item.updatedAt,
    url: d.htmlUrl,
  };
}

function taskSummary(item: StoredItem) {
  const d = item.data as unknown as TaskData;
  return {
    id: item.sk.replace(/^TASK#/, ''),
    title: d.title,
    status: d.status ?? item.state,
    assignees: d.assignees ?? [],
    contentRef: d.contentRef,
    projectNumber: d.projectNumber,
    archived: d.archived,
    updatedAt: item.updatedAt,
    source: 'projects_v2' as const,
  };
}

function edgeSummary(e: EdgeData) {
  return {
    type: e.type,
    id: e.id,
    repo: e.repo,
    number: e.number,
    title: e.title,
    state: e.state,
    updatedAt: e.updatedAt,
  };
}

function attachmentSummary(item: StoredItem) {
  const d = item.data as { sourceUrl?: string; mimeType?: string; bytes?: number; parent?: string; alt?: string };
  return {
    id: item.sk.split('#').pop(),
    mimeType: d.mimeType,
    bytes: d.bytes,
    parent: d.parent,
    alt: d.alt,
    sourceUrl: d.sourceUrl,
  };
}

function snippetFor(item: StoredItem, query: string): string {
  const body = String((item.data as { body?: string }).body ?? '');
  const idx = body.toLowerCase().indexOf(query.toLowerCase().split(/\s+/)[0] ?? '');
  if (idx < 0) return body.slice(0, 160);
  const start = Math.max(0, idx - 40);
  return body.slice(start, start + 160);
}
