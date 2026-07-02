import type { Edge, EdgeData, Entity, IssueData, PullRequestData, TaskData } from './types.js';
import { padNum, skFor, slug } from './util.js';

/**
 * Derive relation items for an entity. Edges are denormalized (title, state)
 * so user-workload and label reads answer from the edge partition alone.
 * Pure: both store adapters persist whatever this returns.
 */
export function deriveEdges(entity: Entity): Edge[] {
  switch (entity.type) {
    case 'issue':
      return issueEdges(entity);
    case 'pull_request':
      return prEdges(entity);
    case 'task':
      return taskEdges(entity);
    default:
      return [];
  }
}

function base(entity: Entity): Omit<EdgeData, 'rel' | 'user' | 'label'> {
  return {
    targetSk: skFor(entity),
    type: entity.type,
    id: entity.id,
    repo: entity.repo,
    title: (entity.data as { title?: string }).title,
    state: entity.state,
    updatedAt: entity.updatedAt,
  };
}

function issueEdges(entity: Entity): Edge[] {
  const d = entity.data as unknown as IssueData;
  const repo = entity.repo ?? '';
  const suffix = `ISSUE#${repo}#${padNum(d.number)}`;
  const edges: Edge[] = [];
  for (const login of d.assignees ?? []) {
    edges.push(userEdge(entity, login, 'assignee', suffix, { number: d.number }));
  }
  if (d.author) edges.push(userEdge(entity, d.author, 'author', suffix, { number: d.number }));
  for (const label of d.labels ?? []) {
    edges.push(labelEdge(entity, label, suffix, { number: d.number }));
  }
  return edges;
}

function prEdges(entity: Entity): Edge[] {
  const d = entity.data as unknown as PullRequestData;
  const repo = entity.repo ?? '';
  const suffix = `PR#${repo}#${padNum(d.number)}`;
  const edges: Edge[] = [];
  for (const login of d.assignees ?? []) {
    edges.push(userEdge(entity, login, 'assignee', suffix, { number: d.number }));
  }
  if (d.author) edges.push(userEdge(entity, d.author, 'author', suffix, { number: d.number }));

  const reviewed = new Set(Object.keys(d.reviews ?? {}));
  for (const login of d.requestedReviewers ?? []) {
    edges.push(userEdge(entity, login, 'reviewer', suffix, { number: d.number, reviewState: 'pending' }));
  }
  for (const login of reviewed) {
    if ((d.requestedReviewers ?? []).includes(login)) continue;
    edges.push(userEdge(entity, login, 'reviewer', suffix, { number: d.number, reviewState: 'done' }));
  }
  for (const label of d.labels ?? []) {
    edges.push(labelEdge(entity, label, suffix, { number: d.number }));
  }
  for (const issueRef of d.linkedIssues ?? []) {
    // issueRef: owner/name#123
    const i = issueRef.lastIndexOf('#');
    if (i <= 0) continue;
    const issueRepo = issueRef.slice(0, i);
    const issueNum = Number(issueRef.slice(i + 1));
    if (!Number.isFinite(issueNum)) continue;
    edges.push({
      sk: `EDGE#ISSUELINK#${issueRepo}#${padNum(issueNum)}#${suffix}`,
      updatedAt: entity.updatedAt,
      data: { ...base(entity), number: d.number },
    });
  }
  return edges;
}

function taskEdges(entity: Entity): Edge[] {
  const d = entity.data as unknown as TaskData;
  const suffix = `TASK#${entity.id}`;
  const edges: Edge[] = [];
  for (const login of d.assignees ?? []) {
    edges.push(userEdge(entity, login, 'assignee', suffix, {}));
  }
  return edges;
}

function userEdge(
  entity: Entity,
  login: string,
  rel: 'assignee' | 'author' | 'reviewer',
  suffix: string,
  extra: Partial<EdgeData>,
): Edge {
  return {
    sk: `EDGE#USER#${login.toLowerCase()}#${rel}#${suffix}`,
    updatedAt: entity.updatedAt,
    data: { ...base(entity), rel, user: login, ...extra },
  };
}

function labelEdge(entity: Entity, label: string, suffix: string, extra: Partial<EdgeData>): Edge {
  return {
    sk: `EDGE#LABEL#${slug(label)}#${suffix}`,
    updatedAt: entity.updatedAt,
    data: { ...base(entity), label, ...extra },
  };
}
