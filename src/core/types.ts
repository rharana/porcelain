/**
 * Canonical entity model. Everything the mirror stores is one of these.
 * `updatedAt` is the last-write-wins clock; ties apply the write.
 */

export type EntityType =
  | 'repo'
  | 'issue'
  | 'pull_request'
  | 'task'
  | 'user'
  | 'label'
  | 'milestone'
  | 'comment'
  | 'commit'
  | 'release'
  | 'check_run'
  | 'attachment';

export interface Entity {
  type: EntityType;
  /** Canonical id, unique within (project, type). See docs/03-data-model.md. */
  id: string;
  /** owner/name when the entity is repo-scoped. */
  repo?: string;
  /** Normalized state: open | closed | merged | archived | done | ... */
  state?: string;
  updatedAt: string;
  data: Record<string, unknown>;
}

export interface RepoData {
  fullName: string;
  description?: string;
  defaultBranch?: string;
  private?: boolean;
  topics?: string[];
  pushedAt?: string;
  archived?: boolean;
  htmlUrl?: string;
}

export interface IssueData {
  number: number;
  title: string;
  body?: string;
  state: string;
  stateReason?: string;
  labels: string[];
  assignees: string[];
  author?: string;
  milestone?: string;
  commentCount?: number;
  htmlUrl?: string;
  createdAt?: string;
  closedAt?: string;
}

export interface ReviewState {
  state: string;
  submittedAt?: string;
}

export interface CheckState {
  status: string;
  conclusion?: string;
}

export interface PullRequestData {
  number: number;
  title: string;
  body?: string;
  state: string;
  draft?: boolean;
  author?: string;
  assignees: string[];
  requestedReviewers: string[];
  /** login -> latest review state */
  reviews: Record<string, ReviewState>;
  /** check name -> latest state */
  checks: Record<string, CheckState>;
  checksRollup?: 'pending' | 'success' | 'failure';
  labels: string[];
  files?: { changed?: number; additions?: number; deletions?: number; names?: string[] };
  linkedIssues: string[];
  base?: string;
  head?: string;
  mergedAt?: string;
  mergedBy?: string;
  htmlUrl?: string;
  createdAt?: string;
  closedAt?: string;
}

export interface TaskData {
  title?: string;
  status?: string;
  assignees: string[];
  projectNumber?: number;
  projectTitle?: string;
  /** field name -> rendered value, from Projects v2 */
  fieldValues?: Record<string, string>;
  /** e.g. issue:owner/name#12 when the item wraps an issue or PR */
  contentRef?: string;
  contentType?: string;
  archived?: boolean;
  url?: string;
  sparse?: boolean;
}

export interface UserData {
  login: string;
  name?: string;
  avatarUrl?: string;
  htmlUrl?: string;
}

export interface CommentData {
  author?: string;
  body?: string;
  kind: 'issue' | 'review' | 'review_comment';
  issueNumber: number;
  createdAt?: string;
  htmlUrl?: string;
}

export interface CommitData {
  sha: string;
  message: string;
  authorLogin?: string;
  authorName?: string;
  ref?: string;
  timestamp?: string;
  htmlUrl?: string;
}

export interface AttachmentData {
  sourceUrl: string;
  mimeType: string;
  bytes: number;
  storedKey: string;
  /** sk of the entity whose body referenced the image */
  parent: string;
  alt?: string;
}

/** Denormalized relation item written next to entities. */
export interface Edge {
  sk: string;
  updatedAt: string;
  data: EdgeData;
}

export interface EdgeData {
  targetSk: string;
  type: EntityType;
  id: string;
  repo?: string;
  number?: number;
  title?: string;
  state?: string;
  rel?: 'assignee' | 'author' | 'reviewer';
  user?: string;
  label?: string;
  /** for reviewer edges: pending | done */
  reviewState?: string;
  updatedAt?: string;
}
