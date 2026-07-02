import { describe, expect, it } from 'vitest';
import issueOpened from '../../tests/fixtures/issues.opened.json';
import prOpened from '../../tests/fixtures/pull_request.opened.json';
import reviewSubmitted from '../../tests/fixtures/pull_request_review.submitted.json';
import checkCompleted from '../../tests/fixtures/check_run.completed.json';
import commentCreated from '../../tests/fixtures/issue_comment.created.json';
import push from '../../tests/fixtures/push.json';
import pv2Edited from '../../tests/fixtures/projects_v2_item.edited.json';
import { clone } from '../../tests/helpers.js';
import { normalizeEvent, parseLinkedIssues, rollupChecks } from './normalize.js';
import type { StoredItem } from './store.js';
import type { IssueData, PullRequestData } from './types.js';

const noLookup = { lookup: async () => null, receivedAt: '2026-06-30T16:00:00Z' };

describe('normalizeEvent', () => {
  it('maps issues.opened to issue, users and milestone entities', async () => {
    const r = await normalizeEvent('issues', clone(issueOpened), noLookup);
    const issue = r.entities.find((e) => e.type === 'issue')!;
    expect(issue.id).toBe('acme/api#42');
    expect(issue.state).toBe('open');
    const d = issue.data as unknown as IssueData;
    expect(d.labels).toEqual(['bug', 'frontend']);
    expect(d.assignees).toEqual(['alice']);
    expect(d.author).toBe('carol');
    expect(d.milestone).toBe('v1.0');
    expect(r.entities.filter((e) => e.type === 'user').map((e) => e.id).sort()).toEqual(['alice', 'carol']);
    expect(r.entities.some((e) => e.type === 'milestone')).toBe(true);
  });

  it('maps issues.deleted to a delete', async () => {
    const p = clone(issueOpened);
    p.action = 'deleted';
    const r = await normalizeEvent('issues', p, noLookup);
    expect(r.deletes).toEqual(['ISSUE#acme/api#00000042']);
    expect(r.entities).toHaveLength(0);
  });

  it('parses closing keywords into linked issues', async () => {
    const r = await normalizeEvent('pull_request', clone(prOpened), noLookup);
    const pr = r.entities.find((e) => e.type === 'pull_request')!;
    expect((pr.data as unknown as PullRequestData).linkedIssues).toEqual(['acme/api#42']);
    expect((pr.data as unknown as PullRequestData).requestedReviewers).toEqual(['bob']);
  });

  it('merges review state onto the existing PR entity', async () => {
    const existing: StoredItem = {
      sk: 'PR#acme/api#00000007',
      type: 'pull_request',
      state: 'open',
      repo: 'acme/api',
      updatedAt: '2026-06-30T10:00:00Z',
      data: { number: 7, reviews: {}, checks: { lint: { status: 'completed', conclusion: 'success' } } },
    };
    const r = await normalizeEvent('pull_request_review', clone(reviewSubmitted), {
      ...noLookup,
      lookup: async () => existing,
    });
    const pr = r.entities.find((e) => e.type === 'pull_request')!;
    const d = pr.data as unknown as PullRequestData;
    expect(d.reviews['bob']).toMatchObject({ state: 'approved' });
    expect(d.checks['lint']).toBeDefined(); // rollups preserved
    expect(pr.updatedAt).toBe('2026-06-30T12:00:00Z'); // review time wins over stale pr.updated_at
    // Review body becomes a comment
    expect(r.entities.some((e) => e.type === 'comment')).toBe(true);
  });

  it('rolls check runs up onto associated PRs', async () => {
    const existing: StoredItem = {
      sk: 'PR#acme/api#00000007',
      type: 'pull_request',
      state: 'open',
      repo: 'acme/api',
      updatedAt: '2026-06-30T10:00:00Z',
      data: { number: 7, reviews: {}, checks: {} },
    };
    const r = await normalizeEvent('check_run', clone(checkCompleted), {
      ...noLookup,
      lookup: async (sk) => (sk === existing.sk ? existing : null),
    });
    expect(r.entities.some((e) => e.type === 'check_run')).toBe(true);
    const pr = r.entities.find((e) => e.type === 'pull_request')!;
    const d = pr.data as unknown as PullRequestData;
    expect(d.checks['ci / test']).toMatchObject({ conclusion: 'success' });
    expect(d.checksRollup).toBe('success');
  });

  it('refreshes the issue when a comment arrives', async () => {
    const r = await normalizeEvent('issue_comment', clone(commentCreated), noLookup);
    const types = r.entities.map((e) => e.type).sort();
    expect(types).toContain('comment');
    expect(types).toContain('issue');
    const issue = r.entities.find((e) => e.type === 'issue')!;
    expect((issue.data as unknown as IssueData).commentCount).toBe(1);
  });

  it('maps push to commit entities and refreshes the repo', async () => {
    const r = await normalizeEvent('push', clone(push), noLookup);
    expect(r.entities.some((e) => e.type === 'repo')).toBe(true);
    const commit = r.entities.find((e) => e.type === 'commit')!;
    expect(commit.id).toBe('acme/api@def5678abc');
    expect((commit.data as { ref?: string }).ref).toBe('main');
  });

  it('creates a sparse task for projects_v2_item without credentials', async () => {
    const r = await normalizeEvent('projects_v2_item', clone(pv2Edited), noLookup);
    const task = r.entities.find((e) => e.type === 'task')!;
    expect(task.id).toBe('pv2:PVTI_abc123');
    expect(task.state).toBe('open');
    expect((task.data as { sparse?: boolean }).sparse).toBe(true);
  });

  it('enriches the task when a GitHub client is available', async () => {
    const r = await normalizeEvent('projects_v2_item', clone(pv2Edited), {
      ...noLookup,
      enrichTask: async () => ({ title: 'Login bug', status: 'In progress', assignees: ['alice'] }),
    });
    const task = r.entities.find((e) => e.type === 'task')!;
    expect(task.state).toBe('in-progress');
    expect((task.data as { title?: string }).title).toBe('Login bug');
  });

  it('reports unknown events as ignored', async () => {
    const r = await normalizeEvent('watch', { action: 'started' }, noLookup);
    expect(r.ignored).toBe(true);
  });
});

describe('parseLinkedIssues', () => {
  it('handles same-repo, cross-repo and mixed keywords', () => {
    const body = 'Fixes #1, closes other/repo#22 and resolved: #3. Relates to #99.';
    expect(parseLinkedIssues('acme/api', body)).toEqual(['acme/api#1', 'other/repo#22', 'acme/api#3']);
  });
});

describe('rollupChecks', () => {
  it('failure dominates, pending beats success', () => {
    expect(rollupChecks({ a: { status: 'completed', conclusion: 'success' } })).toBe('success');
    expect(rollupChecks({ a: { status: 'in_progress' } })).toBe('pending');
    expect(
      rollupChecks({
        a: { status: 'in_progress' },
        b: { status: 'completed', conclusion: 'failure' },
      }),
    ).toBe('failure');
  });
});
