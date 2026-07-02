import { describe, expect, it } from 'vitest';
import { parseConfig, projectsForRepo, webhookSecretsFor } from './config.js';

const minimal = {
  projects: [{ id: 'acme', name: 'Acme', repos: ['acme/api'] }],
};

describe('parseConfig', () => {
  it('accepts a minimal config and applies defaults', () => {
    const c = parseConfig(minimal);
    expect(c.images.enabled).toBe(true);
    expect(c.events.ttlDays).toBe(30);
    expect(c.projects[0]?.projectsV2).toEqual([]);
  });

  it('rejects duplicate project ids', () => {
    expect(() =>
      parseConfig({
        projects: [
          { id: 'acme', name: 'A', repos: ['a/b'] },
          { id: 'acme', name: 'B', repos: ['c/d'] },
        ],
      }),
    ).toThrow(/duplicate project id/);
  });

  it('rejects malformed repos, ids, hashes and secret refs', () => {
    expect(() => parseConfig({ projects: [{ id: 'acme', name: 'A', repos: ['not-a-repo'] }] })).toThrow(
      /repos/,
    );
    expect(() => parseConfig({ projects: [{ id: 'Bad Id', name: 'A', repos: ['a/b'] }] })).toThrow();
    expect(() =>
      parseConfig({ ...minimal, apiKeys: [{ id: 'k', hash: 'nothex', projects: ['*'] }] }),
    ).toThrow(/sha256/);
    expect(() => parseConfig({ ...minimal, webhook: { secretRef: 'plaintext' } })).toThrow(/env:/);
  });

  it('routes repos to every containing project, case-insensitively', () => {
    const c = parseConfig({
      projects: [
        { id: 'a', name: 'A', repos: ['acme/api'] },
        { id: 'b', name: 'B', repos: ['acme/api', 'acme/web'] },
      ],
    });
    expect(projectsForRepo(c, 'ACME/API').map((p) => p.id)).toEqual(['a', 'b']);
    expect(projectsForRepo(c, 'acme/web').map((p) => p.id)).toEqual(['b']);
    expect(projectsForRepo(c, 'nope/nope')).toEqual([]);
  });

  it('collects deployment and per-project webhook secrets', async () => {
    const c = parseConfig({
      webhook: { secretRef: 'literal:global' },
      projects: [
        { id: 'a', name: 'A', repos: ['acme/api'], webhookSecretRef: 'literal:project' },
        { id: 'b', name: 'B', repos: ['acme/api'] },
      ],
    });
    const secrets = await webhookSecretsFor(c, projectsForRepo(c, 'acme/api'));
    expect(secrets.sort()).toEqual(['global', 'project']);
  });
});
