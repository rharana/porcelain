import type { StoredItem } from './store.js';
import type {
  CheckState,
  CommentData,
  Entity,
  IssueData,
  PullRequestData,
  ReviewState,
  TaskData,
} from './types.js';
import { issueSk, nowIso, padNum, prSk, slug } from './util.js';

/**
 * Webhook payload -> canonical entities. One handler per GitHub event type;
 * unhandled events are reported as ignored (the audit log still records them).
 *
 * Handlers that need current mirror state (review and check rollups live on
 * the PR entity but arrive in their own events) read through ctx.lookup.
 */

export interface NormalizeContext {
  lookup: (sk: string) => Promise<StoredItem | null>;
  /** Optional Projects v2 item enrichment through the GitHub API. */
  enrichTask?: (nodeId: string) => Promise<Partial<TaskData> | null>;
  receivedAt?: string;
}

export interface NormalizeResult {
  entities: Entity[];
  deletes: string[];
  ignored?: boolean;
}

type Payload = Record<string, any>;

export async function normalizeEvent(
  event: string,
  payload: Payload,
  ctx: NormalizeContext,
): Promise<NormalizeResult> {
  const handler = HANDLERS[event];
  if (!handler) return { entities: [], deletes: [], ignored: true };
  return handler(payload, ctx);
}

type Handler = (payload: Payload, ctx: NormalizeContext) => Promise<NormalizeResult>;

const HANDLERS: Record<string, Handler> = {
  ping: async () => ({ entities: [], deletes: [], ignored: true }),

  repository: async (p) => {
    const entity = repoEntity(p.repository);
    if (p.action === 'deleted') return { entities: [], deletes: [`REPO#${p.repository.full_name}`] };
    return { entities: [entity], deletes: [] };
  },

  issues: async (p, ctx) => {
    const repo = p.repository.full_name as string;
    const issue = issueEntity(repo, p.issue);
    if (p.action === 'deleted') {
      return { entities: [], deletes: [issueSk(repo, p.issue.number)] };
    }
    const entities = [issue, ...userEntities(ctx, p.issue.user, ...(p.issue.assignees ?? []))];
    if (p.issue.milestone) entities.push(milestoneEntity(repo, p.issue.milestone));
    return { entities, deletes: [] };
  },

  issue_comment: async (p, ctx) => {
    const repo = p.repository.full_name as string;
    const sk = `COMMENT#${repo}#${padNum(p.issue.number)}#${p.comment.id}`;
    if (p.action === 'deleted') {
      return { entities: [issueEntity(repo, p.issue)], deletes: [sk] };
    }
    // The payload carries the full issue: refresh it in the same delivery.
    const comment = commentEntity(repo, p.issue.number, p.comment, 'issue');
    return {
      entities: [comment, issueEntity(repo, p.issue), ...userEntities(ctx, p.comment.user)],
      deletes: [],
    };
  },

  pull_request: async (p, ctx) => {
    const repo = p.repository.full_name as string;
    const existing = await ctx.lookup(prSk(repo, p.pull_request.number));
    const pr = prEntity(repo, p.pull_request, existing);
    const entities = [
      pr,
      ...userEntities(
        ctx,
        p.pull_request.user,
        ...(p.pull_request.assignees ?? []),
        ...(p.pull_request.requested_reviewers ?? []).filter((r: Payload) => r?.login),
      ),
    ];
    return { entities, deletes: [] };
  },

  pull_request_review: async (p, ctx) => {
    const repo = p.repository.full_name as string;
    const number = p.pull_request.number as number;
    const existing = await ctx.lookup(prSk(repo, number));
    const pr = prEntity(repo, p.pull_request, existing);
    if (p.review?.user?.login && p.action !== 'dismissed') {
      const reviews = { ...(pr.data as unknown as PullRequestData).reviews };
      reviews[p.review.user.login] = {
        state: String(p.review.state ?? '').toLowerCase(),
        submittedAt: p.review.submitted_at ?? undefined,
      };
      (pr.data as unknown as PullRequestData).reviews = reviews;
    } else if (p.review?.user?.login && p.action === 'dismissed') {
      const reviews = { ...(pr.data as unknown as PullRequestData).reviews };
      reviews[p.review.user.login] = { state: 'dismissed', submittedAt: p.review.submitted_at ?? undefined };
      (pr.data as unknown as PullRequestData).reviews = reviews;
    }
    pr.updatedAt = laterOf(pr.updatedAt, p.review?.submitted_at);
    const entities: Entity[] = [pr, ...userEntities(ctx, p.review?.user)];
    if (p.review?.body) {
      entities.push(reviewCommentEntity(repo, number, p.review, 'review'));
    }
    return { entities, deletes: [] };
  },

  pull_request_review_comment: async (p, ctx) => {
    const repo = p.repository.full_name as string;
    const number = p.pull_request.number as number;
    const sk = `COMMENT#${repo}#${padNum(number)}#${p.comment.id}`;
    if (p.action === 'deleted') return { entities: [], deletes: [sk] };
    return {
      entities: [commentEntity(repo, number, p.comment, 'review_comment'), ...userEntities(ctx, p.comment.user)],
      deletes: [],
    };
  },

  push: async (p, ctx) => {
    const repo = p.repository.full_name as string;
    const ref = String(p.ref ?? '').replace('refs/heads/', '');
    const entities: Entity[] = [repoEntity(p.repository)];
    const commits: Payload[] = (p.commits ?? []).slice(-20);
    for (const c of commits) {
      entities.push({
        type: 'commit',
        id: `${repo}@${c.id}`,
        repo,
        updatedAt: c.timestamp ?? ctx.receivedAt ?? nowIso(),
        data: {
          sha: c.id,
          message: String(c.message ?? '').slice(0, 2000),
          authorLogin: c.author?.username,
          authorName: c.author?.name,
          ref,
          timestamp: c.timestamp,
          htmlUrl: c.url,
        },
      });
    }
    return { entities, deletes: [] };
  },

  label: async (p, ctx) => {
    const repo = p.repository.full_name as string;
    const sk = `LABEL#${repo}#${p.label.name}`;
    if (p.action === 'deleted') return { entities: [], deletes: [sk] };
    return { entities: [labelEntity(repo, p.label, ctx)], deletes: [] };
  },

  milestone: async (p) => {
    const repo = p.repository.full_name as string;
    if (p.action === 'deleted') {
      return { entities: [], deletes: [`MILESTONE#${repo}#${p.milestone.number}`] };
    }
    return { entities: [milestoneEntity(repo, p.milestone)], deletes: [] };
  },

  release: async (p, ctx) => {
    const repo = p.repository.full_name as string;
    const tag = p.release.tag_name as string;
    if (p.action === 'deleted') return { entities: [], deletes: [`RELEASE#${repo}#${tag}`] };
    return {
      entities: [
        {
          type: 'release',
          id: `${repo}@${tag}`,
          repo,
          state: p.release.draft ? 'draft' : 'published',
          updatedAt: p.release.published_at ?? p.release.created_at ?? ctx.receivedAt ?? nowIso(),
          data: {
            tag,
            name: p.release.name ?? tag,
            draft: !!p.release.draft,
            prerelease: !!p.release.prerelease,
            publishedAt: p.release.published_at,
            author: p.release.author?.login,
            htmlUrl: p.release.html_url,
          },
        },
      ],
      deletes: [],
    };
  },

  check_run: async (p, ctx) => {
    const repo = p.repository.full_name as string;
    const run = p.check_run;
    const sha = run.head_sha as string;
    const name = String(run.name ?? 'check');
    const updatedAt = run.completed_at ?? run.started_at ?? ctx.receivedAt ?? nowIso();
    const entities: Entity[] = [
      {
        type: 'check_run',
        id: `${repo}@${sha}#${slug(name)}`,
        repo,
        state: run.conclusion ?? run.status ?? 'queued',
        updatedAt,
        data: {
          name,
          status: run.status,
          conclusion: run.conclusion ?? undefined,
          sha,
          prNumbers: (run.pull_requests ?? []).map((pr: Payload) => pr.number),
          htmlUrl: run.html_url,
        },
      },
    ];
    // Roll the check state up onto every associated PR we mirror.
    for (const prRef of run.pull_requests ?? []) {
      const existing = await ctx.lookup(prSk(repo, prRef.number));
      if (!existing) continue;
      const data = { ...(existing.data as unknown as PullRequestData) };
      data.checks = { ...(data.checks ?? {}) };
      data.checks[name] = { status: run.status, conclusion: run.conclusion ?? undefined };
      data.checksRollup = rollupChecks(data.checks);
      entities.push({
        type: 'pull_request',
        id: `${repo}#${prRef.number}`,
        repo,
        state: existing.state,
        updatedAt: laterOf(existing.updatedAt, updatedAt),
        data: data as unknown as Record<string, unknown>,
      });
    }
    return { entities, deletes: [] };
  },

  projects_v2_item: async (p, ctx) => {
    const item = p.projects_v2_item;
    const nodeId = item.node_id as string;
    const id = `pv2:${nodeId}`;
    if (p.action === 'deleted') return { entities: [], deletes: [`TASK#${id}`] };

    let data: TaskData = {
      assignees: [],
      contentType: item.content_type,
      archived: item.archived_at != null,
      sparse: true,
    };
    if (ctx.enrichTask) {
      try {
        const enriched = await ctx.enrichTask(nodeId);
        if (enriched) data = { ...data, ...enriched, sparse: false };
      } catch {
        // Enrichment is best-effort; the sparse task still mirrors existence.
      }
    }
    const state = data.archived ? 'archived' : (data.status ? slug(data.status) : 'open');
    return {
      entities: [
        {
          type: 'task',
          id,
          state,
          updatedAt: item.updated_at ?? ctx.receivedAt ?? nowIso(),
          data: data as unknown as Record<string, unknown>,
        },
      ],
      deletes: [],
    };
  },
};

// ---------------------------------------------------------------------------
// Entity builders (shared with backfill)
// ---------------------------------------------------------------------------

export function repoEntity(repo: Payload): Entity {
  return {
    type: 'repo',
    id: repo.full_name,
    repo: repo.full_name,
    state: repo.archived ? 'archived' : 'active',
    updatedAt: repo.pushed_at ?? repo.updated_at ?? nowIso(),
    data: {
      fullName: repo.full_name,
      description: repo.description ?? undefined,
      defaultBranch: repo.default_branch,
      private: !!repo.private,
      topics: repo.topics ?? [],
      pushedAt: repo.pushed_at ?? undefined,
      archived: !!repo.archived,
      htmlUrl: repo.html_url,
    },
  };
}

export function issueEntity(repo: string, issue: Payload): Entity {
  const data: IssueData = {
    number: issue.number,
    title: issue.title ?? '',
    body: issue.body ?? undefined,
    state: issue.state,
    stateReason: issue.state_reason ?? undefined,
    labels: (issue.labels ?? []).map((l: Payload) => (typeof l === 'string' ? l : l.name)).filter(Boolean),
    assignees: (issue.assignees ?? []).map((a: Payload) => a.login).filter(Boolean),
    author: issue.user?.login,
    milestone: issue.milestone?.title ?? undefined,
    commentCount: issue.comments,
    htmlUrl: issue.html_url,
    createdAt: issue.created_at,
    closedAt: issue.closed_at ?? undefined,
  };
  return {
    type: 'issue',
    id: `${repo}#${issue.number}`,
    repo,
    state: issue.state,
    updatedAt: issue.updated_at ?? issue.created_at ?? nowIso(),
    data: data as unknown as Record<string, unknown>,
  };
}

/**
 * Build a PR entity from a webhook/REST pull object, preserving rollups
 * (reviews, checks, file names) that only exist on the mirrored entity.
 */
export function prEntity(repo: string, pr: Payload, existing?: StoredItem | null): Entity {
  const prev = (existing?.data ?? {}) as Partial<PullRequestData>;
  const merged = pr.merged === true || pr.merged_at != null;
  const data: PullRequestData = {
    number: pr.number,
    title: pr.title ?? '',
    body: pr.body ?? undefined,
    state: merged ? 'merged' : pr.state,
    draft: !!pr.draft,
    author: pr.user?.login,
    assignees: (pr.assignees ?? []).map((a: Payload) => a.login).filter(Boolean),
    requestedReviewers: (pr.requested_reviewers ?? []).map((r: Payload) => r.login).filter(Boolean),
    reviews: (prev.reviews as Record<string, ReviewState>) ?? {},
    checks: (prev.checks as Record<string, CheckState>) ?? {},
    checksRollup: prev.checksRollup,
    labels: (pr.labels ?? []).map((l: Payload) => (typeof l === 'string' ? l : l.name)).filter(Boolean),
    files: {
      changed: pr.changed_files ?? prev.files?.changed,
      additions: pr.additions ?? prev.files?.additions,
      deletions: pr.deletions ?? prev.files?.deletions,
      names: prev.files?.names,
    },
    linkedIssues: parseLinkedIssues(repo, pr.body ?? ''),
    base: pr.base?.ref,
    head: pr.head?.ref,
    mergedAt: pr.merged_at ?? undefined,
    mergedBy: pr.merged_by?.login ?? undefined,
    htmlUrl: pr.html_url,
    createdAt: pr.created_at,
    closedAt: pr.closed_at ?? undefined,
  };
  return {
    type: 'pull_request',
    id: `${repo}#${pr.number}`,
    repo,
    state: data.state,
    updatedAt: pr.updated_at ?? pr.created_at ?? nowIso(),
    data: data as unknown as Record<string, unknown>,
  };
}

export function commentEntity(
  repo: string,
  issueNumber: number,
  comment: Payload,
  kind: CommentData['kind'],
): Entity {
  const data: CommentData = {
    author: comment.user?.login,
    body: comment.body ?? undefined,
    kind,
    issueNumber,
    createdAt: comment.created_at,
    htmlUrl: comment.html_url,
  };
  return {
    type: 'comment',
    id: `${repo}#${issueNumber}#${comment.id}`,
    repo,
    updatedAt: comment.updated_at ?? comment.created_at ?? nowIso(),
    data: data as unknown as Record<string, unknown>,
  };
}

function reviewCommentEntity(repo: string, prNumber: number, review: Payload, kind: 'review'): Entity {
  return commentEntity(repo, prNumber, { ...review, created_at: review.submitted_at, updated_at: review.submitted_at }, kind);
}

export function labelEntity(repo: string, label: Payload, ctx?: NormalizeContext): Entity {
  return {
    type: 'label',
    id: `${repo}#${label.name}`,
    repo,
    updatedAt: ctx?.receivedAt ?? nowIso(),
    data: { name: label.name, color: label.color, description: label.description ?? undefined },
  };
}

export function milestoneEntity(repo: string, m: Payload): Entity {
  return {
    type: 'milestone',
    id: `${repo}#${m.number}`,
    repo,
    state: m.state,
    updatedAt: m.updated_at ?? m.created_at ?? nowIso(),
    data: {
      number: m.number,
      title: m.title,
      state: m.state,
      dueOn: m.due_on ?? undefined,
      description: m.description ?? undefined,
    },
  };
}

export function userEntity(u: Payload, updatedAt: string): Entity {
  return {
    type: 'user',
    id: u.login,
    updatedAt,
    data: { login: u.login, name: u.name ?? undefined, avatarUrl: u.avatar_url, htmlUrl: u.html_url },
  };
}

function userEntities(ctx: NormalizeContext, ...users: (Payload | undefined | null)[]): Entity[] {
  const at = ctx.receivedAt ?? nowIso();
  const seen = new Set<string>();
  const out: Entity[] = [];
  for (const u of users) {
    if (!u?.login || seen.has(u.login) || u.type === 'Bot') continue;
    seen.add(u.login);
    out.push(userEntity(u, at));
  }
  return out;
}

/** "closes #12", "fixes owner/name#34", "resolved #5" -> canonical issue ids. */
export function parseLinkedIssues(repo: string, body: string): string[] {
  const out = new Set<string>();
  const re = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:([\w.-]+\/[\w.-]+))?#(\d+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    out.add(`${m[1] ?? repo}#${m[2]}`);
  }
  return [...out];
}

export function rollupChecks(checks: Record<string, CheckState>): 'pending' | 'success' | 'failure' {
  let rollup: 'pending' | 'success' | 'failure' = 'success';
  for (const c of Object.values(checks)) {
    if (['failure', 'timed_out', 'cancelled', 'action_required'].includes(c.conclusion ?? '')) return 'failure';
    if (c.status !== 'completed') rollup = 'pending';
  }
  return rollup;
}

function laterOf(a: string, b?: string): string {
  if (!b) return a;
  return b > a ? b : a;
}
