import { describe, expect, it } from 'vitest';
import issueOpened from '../fixtures/issues.opened.json';
import commentCreated from '../fixtures/issue_comment.created.json';
import prOpened from '../fixtures/pull_request.opened.json';
import reviewSubmitted from '../fixtures/pull_request_review.submitted.json';
import checkCompleted from '../fixtures/check_run.completed.json';
import push from '../fixtures/push.json';
import pv2Edited from '../fixtures/projects_v2_item.edited.json';
import { clone, deliver, testDeps } from '../helpers.js';
import { QueryService } from '../../src/core/query.js';

describe('webhook ingestion end to end', () => {
  it('rejects invalid signatures before any processing', async () => {
    const deps = testDeps();
    const res = await deliver(deps, 'issues', clone(issueOpened), { secret: 'wrong-secret' });
    expect(res.status).toBe(401);
    expect((await deps.store.listByType('acme', 'issue')).items).toHaveLength(0);
    expect((await deps.store.listEvents('acme')).items).toHaveLength(0);
  });

  it('ignores repositories outside every project', async () => {
    const deps = testDeps();
    const payload = clone(issueOpened);
    payload.repository.full_name = 'stranger/repo';
    const res = await deliver(deps, 'issues', payload);
    expect(res.status).toBe(202);
  });

  it('mirrors an opened issue: entities, edges, images, audit', async () => {
    const deps = testDeps();
    const res = await deliver(deps, 'issues', clone(issueOpened));
    expect(res.status).toBe(200);

    const query = new QueryService(deps.store, deps.config);
    const issues = await query.listIssues('acme');
    expect(issues.items).toHaveLength(1);
    expect(issues.items[0]).toMatchObject({ number: 42, state: 'open', assignees: ['alice'] });

    const detail = await query.getIssue('acme', 'acme/api', 42);
    expect(detail.attachments).toHaveLength(1); // fixture body embeds one image

    const byAssignee = await query.listIssues('acme', { assignee: 'alice' });
    expect(byAssignee.items).toHaveLength(1);

    const events = await query.listEvents('acme');
    expect(events.items[0]).toMatchObject({ event: 'issues', action: 'opened', repo: 'acme/api' });
  });

  it('deduplicates deliveries by GUID', async () => {
    const deps = testDeps();
    await deliver(deps, 'issues', clone(issueOpened), { guid: 'dup-1' });
    const res = await deliver(deps, 'issues', clone(issueOpened), { guid: 'dup-1' });
    expect(res.body['status']).toBe('duplicate');
    expect((await deps.store.listEvents('acme')).items).toHaveLength(1);
  });

  it('never lets stale deliveries regress newer state', async () => {
    const deps = testDeps();
    const newer = clone(issueOpened);
    newer.issue.title = 'Newer title';
    newer.issue.updated_at = '2026-06-30T12:00:00Z';
    await deliver(deps, 'issues', newer);

    const stale = clone(issueOpened); // updated_at 09:00
    stale.issue.title = 'Stale title';
    await deliver(deps, 'issues', stale);

    const item = await deps.store.getBySk('acme', 'ISSUE#acme/api#00000042');
    expect((item!.data as { title: string }).title).toBe('Newer title');
  });

  it('accumulates PR state across pull_request, review and check_run events', async () => {
    const deps = testDeps();
    await deliver(deps, 'pull_request', clone(prOpened));
    await deliver(deps, 'pull_request_review', clone(reviewSubmitted));
    await deliver(deps, 'check_run', clone(checkCompleted));

    const query = new QueryService(deps.store, deps.config);
    const pr = await query.getPullRequest('acme', 'acme/api', 7);
    expect(pr.reviews['bob']).toMatchObject({ state: 'approved' });
    expect(pr.checks['ci / test']).toMatchObject({ conclusion: 'success' });
    expect(pr.checksRollup).toBe('success');
    expect(pr.linkedIssues).toEqual(['acme/api#42']);

    // The linked issue sees the PR through the ISSUELINK edge
    await deliver(deps, 'issues', clone(issueOpened));
    const issue = await query.getIssue('acme', 'acme/api', 42);
    expect(issue.linkedPullRequests).toHaveLength(1);
    expect(issue.linkedPullRequests[0]).toMatchObject({ type: 'pull_request' });

    // Review queue reflects the submitted review
    const bob = await query.getUser('acme', 'bob');
    expect(bob.reviewQueue).toHaveLength(1);
    expect(bob.reviewLoad).toBe(0); // review already done
  });

  it('stores comments and refreshes the parent issue', async () => {
    const deps = testDeps();
    await deliver(deps, 'issues', clone(issueOpened));
    await deliver(deps, 'issue_comment', clone(commentCreated));

    const query = new QueryService(deps.store, deps.config);
    const issue = await query.getIssue('acme', 'acme/api', 42);
    expect(issue.commentCount).toBe(1);
    expect(issue.comments).toHaveLength(1);
    expect(issue.comments[0]).toMatchObject({ author: 'bob', kind: 'issue' });
  });

  it('mirrors push commits and projects_v2 items', async () => {
    const deps = testDeps();
    await deliver(deps, 'push', clone(push));
    await deliver(deps, 'projects_v2_item', clone(pv2Edited));

    const commits = await deps.store.listByType('acme', 'commit');
    expect(commits.items).toHaveLength(1);

    const query = new QueryService(deps.store, deps.config);
    const tasks = await query.listTasks('acme');
    expect(tasks.items).toHaveLength(1);
    expect(tasks.items[0]!.id).toBe('pv2:PVTI_abc123');
  });

  it('falls back to open issues as tasks when the project has no board', async () => {
    const { testConfig } = await import('../helpers.js');
    const deps = testDeps({
      config: testConfig({
        projects: [{ id: 'acme', name: 'Acme', repos: ['acme/api'] }],
        apiKeys: [],
      }),
    });
    await deliver(deps, 'issues', clone(issueOpened));
    const query = new QueryService(deps.store, deps.config);
    const tasks = await query.listTasks('acme');
    expect(tasks.items).toHaveLength(1);
    expect(tasks.items[0]).toMatchObject({ source: 'issues', status: 'open' });
  });

  it('answers who_is_working_on through labels and text', async () => {
    const deps = testDeps();
    await deliver(deps, 'issues', clone(issueOpened));
    const query = new QueryService(deps.store, deps.config);

    const byLabel = await query.whoIsWorkingOn('acme', 'frontend');
    expect(byLabel.workers).toHaveLength(1);
    expect(byLabel.workers[0]).toMatchObject({ user: 'alice' });

    const byText = await query.whoIsWorkingOn('acme', 'Safari');
    expect(byText.workers[0]?.user).toBe('alice');
  });

  it('search ranks title matches above body matches', async () => {
    const deps = testDeps();
    await deliver(deps, 'issues', clone(issueOpened));
    const query = new QueryService(deps.store, deps.config);
    const results = await query.search('acme', 'safari');
    expect(results[0]).toMatchObject({ type: 'issue' });
    expect(results[0]!.snippet.length).toBeGreaterThan(0);
  });

  it('routes one delivery into every project containing the repo', async () => {
    const deps = testDeps({
      config: (await import('../helpers.js')).testConfig({
        projects: [
          { id: 'a', name: 'A', repos: ['acme/api'] },
          { id: 'b', name: 'B', repos: ['acme/api'] },
        ],
        apiKeys: [],
      }),
    });
    await deliver(deps, 'issues', clone(issueOpened));
    expect((await deps.store.listByType('a', 'issue')).items).toHaveLength(1);
    expect((await deps.store.listByType('b', 'issue')).items).toHaveLength(1);
  });
});
