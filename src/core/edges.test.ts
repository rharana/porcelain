import { describe, expect, it } from 'vitest';
import { deriveEdges } from './edges.js';
import type { Entity } from './types.js';

const issue: Entity = {
  type: 'issue',
  id: 'acme/api#42',
  repo: 'acme/api',
  state: 'open',
  updatedAt: '2026-06-30T09:00:00Z',
  data: {
    number: 42,
    title: 'Login bug',
    state: 'open',
    labels: ['bug', 'Front End'],
    assignees: ['Alice'],
    author: 'carol',
  },
};

describe('deriveEdges', () => {
  it('derives assignee, author and label edges for issues', () => {
    const sks = deriveEdges(issue).map((e) => e.sk);
    expect(sks).toContain('EDGE#USER#alice#assignee#ISSUE#acme/api#00000042');
    expect(sks).toContain('EDGE#USER#carol#author#ISSUE#acme/api#00000042');
    expect(sks).toContain('EDGE#LABEL#bug#ISSUE#acme/api#00000042');
    expect(sks).toContain('EDGE#LABEL#front-end#ISSUE#acme/api#00000042');
  });

  it('denormalizes title and state into edge data', () => {
    const edge = deriveEdges(issue).find((e) => e.sk.includes('assignee'))!;
    expect(edge.data.title).toBe('Login bug');
    expect(edge.data.state).toBe('open');
    expect(edge.data.number).toBe(42);
  });

  it('marks reviewer edges pending or done and links issues', () => {
    const pr: Entity = {
      type: 'pull_request',
      id: 'acme/api#7',
      repo: 'acme/api',
      state: 'open',
      updatedAt: '2026-06-30T10:00:00Z',
      data: {
        number: 7,
        title: 'Fix',
        assignees: [],
        requestedReviewers: ['bob'],
        reviews: { dave: { state: 'approved' } },
        labels: [],
        linkedIssues: ['acme/api#42'],
        author: 'alice',
      },
    };
    const edges = deriveEdges(pr);
    const bob = edges.find((e) => e.sk.startsWith('EDGE#USER#bob#reviewer'))!;
    const dave = edges.find((e) => e.sk.startsWith('EDGE#USER#dave#reviewer'))!;
    expect(bob.data.reviewState).toBe('pending');
    expect(dave.data.reviewState).toBe('done');
    expect(edges.some((e) => e.sk === 'EDGE#ISSUELINK#acme/api#00000042#PR#acme/api#00000007')).toBe(true);
  });

  it('produces no edges for entity types without relations', () => {
    const repo: Entity = { type: 'repo', id: 'acme/api', updatedAt: 'x', data: {} };
    expect(deriveEdges(repo)).toEqual([]);
  });
});
