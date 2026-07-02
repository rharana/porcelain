import type { ProjectConfig } from './config.js';
import { getProject } from './config.js';
import { PV2_ITEM_FRAGMENT, projectV2ItemToTask } from './github.js';
import type { IngestDeps } from './ingest.js';
import { applyEntities } from './ingest.js';
import {
  commentEntity,
  issueEntity,
  labelEntity,
  milestoneEntity,
  prEntity,
  repoEntity,
  rollupChecks,
  userEntity,
} from './normalize.js';
import type { Entity, PullRequestData, ReviewState, TaskData } from './types.js';
import { nowIso, prSk, slug } from './util.js';

/**
 * Bootstrap the mirror from the GitHub API so it does not depend on future
 * events only. Resumable at repo granularity (META records completion) and
 * bounded by the backfill caps in configuration.
 */

export interface BackfillReport {
  projectId: string;
  repos: Record<string, Record<string, number>>;
  boards: Record<string, number>;
  startedAt: string;
  finishedAt?: string;
}

export interface BackfillOptions {
  /** Restrict to one repository (owner/name). */
  repo?: string;
  /** Re-run repos already marked complete. */
  force?: boolean;
}

export async function backfillProject(
  projectId: string,
  deps: IngestDeps,
  opts: BackfillOptions = {},
): Promise<BackfillReport> {
  const { config, store, github, log } = deps;
  const project = getProject(config, projectId);
  if (!project) throw new Error(`unknown project "${projectId}"`);
  if (!github) throw new Error('backfill requires GitHub credentials (github.auth in config)');

  const report: BackfillReport = { projectId, repos: {}, boards: {}, startedAt: nowIso() };

  for (const repo of project.repos) {
    if (opts.repo && opts.repo.toLowerCase() !== repo.toLowerCase()) continue;
    const metaKey = `backfill:${repo}`;
    if (!opts.force && (await store.getMeta(projectId, metaKey))) {
      log.info('backfill: repo already complete, skipping (use force to redo)', { repo });
      continue;
    }
    log.info('backfill: repo start', { projectId, repo });
    report.repos[repo] = await backfillRepo(projectId, repo, deps);
    await store.setMeta(projectId, metaKey, { completedAt: nowIso(), counts: report.repos[repo] });
  }

  for (const board of project.projectsV2) {
    const key = `${board.owner}/${board.number}`;
    report.boards[key] = await backfillBoard(projectId, board.owner, board.number, deps);
  }

  report.finishedAt = nowIso();
  await store.setMeta(projectId, 'backfill:last', report);
  return report;
}

async function backfillRepo(
  projectId: string,
  repo: string,
  deps: IngestDeps,
): Promise<Record<string, number>> {
  const { config, github, log } = deps;
  const gh = github!;
  const counts: Record<string, number> = {};
  const users = new Map<string, Entity>();
  const collect = (u: any) => {
    if (u?.login && !users.has(u.login) && u.type !== 'Bot') users.set(u.login, userEntity(u, nowIso()));
  };

  // Repository metadata
  const repoJson = await gh.rest<any>(`/repos/${repo}`);
  await applyEntities(projectId, [repoEntity(repoJson)], [], deps);
  counts['repo'] = 1;

  // Labels and milestones
  for await (const page of gh.paginate<any>(`/repos/${repo}/labels`, config.backfill.maxPages)) {
    await applyEntities(projectId, page.map((l) => labelEntity(repo, l)), [], deps);
    counts['labels'] = (counts['labels'] ?? 0) + page.length;
  }
  for await (const page of gh.paginate<any>(`/repos/${repo}/milestones?state=all`, config.backfill.maxPages)) {
    await applyEntities(projectId, page.map((m) => milestoneEntity(repo, m)), [], deps);
    counts['milestones'] = (counts['milestones'] ?? 0) + page.length;
  }

  // Issues (the listing includes PRs; those are mirrored from /pulls instead)
  for await (const page of gh.paginate<any>(
    `/repos/${repo}/issues?state=all&sort=updated&direction=desc`,
    config.backfill.maxPages,
  )) {
    const issues = page.filter((i) => !i.pull_request);
    for (const i of issues) {
      collect(i.user);
      for (const a of i.assignees ?? []) collect(a);
    }
    await applyEntities(projectId, issues.map((i) => issueEntity(repo, i)), [], deps);
    counts['issues'] = (counts['issues'] ?? 0) + issues.length;
  }

  // Pull requests, with detail (reviews, files, checks) for recent open ones
  const openPrs: any[] = [];
  for await (const page of gh.paginate<any>(
    `/repos/${repo}/pulls?state=all&sort=updated&direction=desc`,
    config.backfill.maxPages,
  )) {
    for (const pr of page) {
      collect(pr.user);
      for (const a of pr.assignees ?? []) collect(a);
      if (pr.state === 'open' && openPrs.length < config.backfill.prDetailLimit) openPrs.push(pr);
    }
    await applyEntities(projectId, page.map((pr) => prEntity(repo, pr)), [], deps);
    counts['pulls'] = (counts['pulls'] ?? 0) + page.length;
  }
  for (const pr of openPrs) {
    try {
      await enrichPullRequest(projectId, repo, pr.number, deps);
      counts['pullsDetailed'] = (counts['pullsDetailed'] ?? 0) + 1;
    } catch (err) {
      log.warn('backfill: PR detail failed', { repo, number: pr.number, error: String(err) });
    }
  }

  // Comments (repo-wide endpoints, newest first)
  for await (const page of gh.paginate<any>(
    `/repos/${repo}/issues/comments?sort=updated&direction=desc`,
    config.backfill.maxPages,
  )) {
    const entities = page
      .map((c) => {
        const num = issueNumberFromUrl(c.issue_url ?? c.html_url);
        if (num === null) return null;
        collect(c.user);
        return commentEntity(repo, num, c, 'issue');
      })
      .filter((e): e is Entity => e !== null);
    await applyEntities(projectId, entities, [], deps);
    counts['comments'] = (counts['comments'] ?? 0) + entities.length;
  }

  // Commits on the default branch (bounded)
  if (config.backfill.commitPages > 0) {
    for await (const page of gh.paginate<any>(`/repos/${repo}/commits`, config.backfill.commitPages)) {
      const entities: Entity[] = page.map((c) => ({
        type: 'commit' as const,
        id: `${repo}@${c.sha}`,
        repo,
        updatedAt: c.commit?.author?.date ?? nowIso(),
        data: {
          sha: c.sha,
          message: String(c.commit?.message ?? '').slice(0, 2000),
          authorLogin: c.author?.login,
          authorName: c.commit?.author?.name,
          ref: repoJson.default_branch,
          timestamp: c.commit?.author?.date,
          htmlUrl: c.html_url,
        },
      }));
      await applyEntities(projectId, entities, [], deps);
      counts['commits'] = (counts['commits'] ?? 0) + entities.length;
    }
  }

  // Releases
  for await (const page of gh.paginate<any>(`/repos/${repo}/releases`, 2)) {
    const entities: Entity[] = page.map((r) => ({
      type: 'release' as const,
      id: `${repo}@${r.tag_name}`,
      repo,
      state: r.draft ? 'draft' : 'published',
      updatedAt: r.published_at ?? r.created_at ?? nowIso(),
      data: {
        tag: r.tag_name,
        name: r.name ?? r.tag_name,
        draft: !!r.draft,
        prerelease: !!r.prerelease,
        publishedAt: r.published_at,
        author: r.author?.login,
        htmlUrl: r.html_url,
      },
    }));
    await applyEntities(projectId, entities, [], deps);
    counts['releases'] = (counts['releases'] ?? 0) + entities.length;
  }

  await applyEntities(projectId, [...users.values()], [], deps);
  counts['users'] = users.size;
  return counts;
}

/** Reviews, file summary and check runs for one PR (open PRs at backfill). */
async function enrichPullRequest(
  projectId: string,
  repo: string,
  number: number,
  deps: IngestDeps,
): Promise<void> {
  const { store, github } = deps;
  const gh = github!;
  const existing = await store.getBySk(projectId, prSk(repo, number));
  if (!existing) return;
  const data = { ...(existing.data as unknown as PullRequestData) };

  const reviews = await gh.rest<any[]>(`/repos/${repo}/pulls/${number}/reviews`);
  const rollup: Record<string, ReviewState> = {};
  for (const r of reviews) {
    if (!r.user?.login) continue;
    rollup[r.user.login] = { state: String(r.state ?? '').toLowerCase(), submittedAt: r.submitted_at };
  }
  data.reviews = rollup;

  const files = await gh.rest<any[]>(`/repos/${repo}/pulls/${number}/files?per_page=100`);
  data.files = {
    changed: files.length,
    additions: files.reduce((s, f) => s + (f.additions ?? 0), 0),
    deletions: files.reduce((s, f) => s + (f.deletions ?? 0), 0),
    names: files.slice(0, 50).map((f) => f.filename),
  };

  const head = (await gh.rest<any>(`/repos/${repo}/pulls/${number}`)).head?.sha;
  if (head) {
    const checks = await gh.rest<any>(`/repos/${repo}/commits/${head}/check-runs?per_page=100`);
    data.checks = {};
    for (const run of checks.check_runs ?? []) {
      data.checks[run.name] = { status: run.status, conclusion: run.conclusion ?? undefined };
    }
    data.checksRollup = rollupChecks(data.checks);
  }

  const entity: Entity = {
    type: 'pull_request',
    id: `${repo}#${number}`,
    repo,
    state: existing.state,
    updatedAt: existing.updatedAt,
    data: data as unknown as Record<string, unknown>,
  };
  await applyEntities(projectId, [entity], [], deps);
}

async function backfillBoard(
  projectId: string,
  owner: string,
  number: number,
  deps: IngestDeps,
): Promise<number> {
  const { github, log } = deps;
  const gh = github!;
  let count = 0;
  let cursor: string | null = null;
  try {
    do {
      const data: any = await gh.graphql(BOARD_QUERY, { owner, number, cursor });
      const projectNode = data?.organization?.projectV2 ?? data?.user?.projectV2;
      if (!projectNode) break;
      const items = projectNode.items;
      const entities: Entity[] = [];
      for (const item of items.nodes ?? []) {
        const task = projectV2ItemToTask(item) as TaskData;
        const state = task.archived ? 'archived' : task.status ? slug(task.status) : 'open';
        entities.push({
          type: 'task',
          id: `pv2:${item.id}`,
          state,
          updatedAt: item.updatedAt ?? nowIso(),
          data: { ...task, sparse: false } as unknown as Record<string, unknown>,
        });
      }
      await applyEntities(projectId, entities, [], deps);
      count += entities.length;
      cursor = items.pageInfo?.hasNextPage ? items.pageInfo.endCursor : null;
    } while (cursor);
  } catch (err) {
    log.warn('backfill: board failed (org and user scopes both tried)', {
      owner,
      number,
      error: String(err),
    });
  }
  return count;
}

const BOARD_QUERY = `
  query ($owner: String!, $number: Int!, $cursor: String) {
    organization(login: $owner) {
      projectV2(number: $number) {
        items(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes { ${PV2_ITEM_FRAGMENT} }
        }
      }
    }
    user(login: $owner) {
      projectV2(number: $number) {
        items(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes { ${PV2_ITEM_FRAGMENT} }
        }
      }
    }
  }
`;

function issueNumberFromUrl(url: string | undefined): number | null {
  if (!url) return null;
  const m = /\/issues\/(\d+)(?:$|[#?])/.exec(url);
  return m ? Number(m[1]) : null;
}
