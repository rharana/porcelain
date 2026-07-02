import { describe, expect, it } from 'vitest';
import { testConfig, TEST_KEY, SCOPED_KEY } from '../../tests/helpers.js';
import { authenticate, canAccessProject, generateApiKey, hashApiKey } from './auth.js';

describe('api keys', () => {
  it('generates distinct keys with the pcl_ prefix', () => {
    const a = generateApiKey();
    const b = generateApiKey();
    expect(a).toMatch(/^pcl_[A-Za-z0-9_-]{20,}$/);
    expect(a).not.toBe(b);
  });

  it('authenticates via Authorization: Bearer', () => {
    const ctx = authenticate({ authorization: `Bearer ${TEST_KEY}` }, testConfig());
    expect(ctx?.keyId).toBe('test');
    expect(ctx?.projects).toEqual(['*']);
  });

  it('authenticates via X-Porcelain-Key', () => {
    const ctx = authenticate({ 'x-porcelain-key': SCOPED_KEY }, testConfig());
    expect(ctx?.keyId).toBe('scoped');
  });

  it('rejects wrong or absent keys', () => {
    const config = testConfig();
    expect(authenticate({ authorization: 'Bearer pcl_wrong' }, config)).toBeNull();
    expect(authenticate({}, config)).toBeNull();
  });

  it('rejects everything when no keys are configured', () => {
    const config = testConfig({ apiKeys: [] });
    expect(authenticate({ authorization: `Bearer ${TEST_KEY}` }, config)).toBeNull();
  });

  it('scopes project access', () => {
    const config = testConfig();
    const scoped = authenticate({ authorization: `Bearer ${SCOPED_KEY}` }, config)!;
    expect(canAccessProject(scoped, 'other')).toBe(true);
    expect(canAccessProject(scoped, 'acme')).toBe(false);
    const all = authenticate({ authorization: `Bearer ${TEST_KEY}` }, config)!;
    expect(canAccessProject(all, 'acme')).toBe(true);
  });

  it('revocation is removing the hash from config', () => {
    const config = testConfig({ apiKeys: [{ id: 'x', hash: hashApiKey('pcl_other'), projects: ['*'] }] });
    expect(authenticate({ authorization: `Bearer ${TEST_KEY}` }, config)).toBeNull();
  });
});
