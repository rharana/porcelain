import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PorcelainConfig } from './config.js';

export interface AuthContext {
  keyId: string;
  /** project ids, or ['*'] for all */
  projects: string[];
}

export function hashApiKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** Format: pcl_<160 bits base64url>. Plaintext is shown once at generation. */
export function generateApiKey(): string {
  return `pcl_${randomBytes(20).toString('base64url')}`;
}

export function extractPresentedKey(headers: Record<string, string | undefined>): string | undefined {
  const auth = headers['authorization'];
  if (auth?.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const alt = headers['x-porcelain-key'];
  if (alt) return alt.trim();
  return undefined;
}

/**
 * Authenticate an MCP request. Hash the presented key and compare against
 * every configured hash in constant time. Returns null on failure.
 */
export function authenticate(
  headers: Record<string, string | undefined>,
  config: PorcelainConfig,
): AuthContext | null {
  const presented = extractPresentedKey(headers);
  if (!presented || config.apiKeys.length === 0) return null;
  const digest = Buffer.from(hashApiKey(presented), 'hex');

  let match: AuthContext | null = null;
  for (const k of config.apiKeys) {
    const stored = Buffer.from(k.hash, 'hex');
    if (stored.length === digest.length && timingSafeEqual(stored, digest)) {
      match = { keyId: k.id, projects: k.projects };
    }
  }
  return match;
}

export function canAccessProject(ctx: AuthContext, projectId: string): boolean {
  return ctx.projects.includes('*') || ctx.projects.includes(projectId);
}
