import type { Entity } from './types.js';

export function padNum(n: number): string {
  return String(n).padStart(8, '0');
}

/** Lowercase, alphanumerics and dashes; stable across stores. */
export function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'x';
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function epochSeconds(d?: Date): number {
  return Math.floor((d ?? new Date()).getTime() / 1000);
}

export function encodeCursor(v: unknown): string {
  return Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');
}

export function decodeCursor<T>(cursor: string | undefined): T | undefined {
  if (!cursor) return undefined;
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as T;
  } catch {
    return undefined;
  }
}

export function truncateUtf8(s: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return { text: s, truncated: false };
  return { text: buf.subarray(0, maxBytes).toString('utf8'), truncated: true };
}

export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** Sort key for an entity, per docs/03-data-model.md. */
export function skFor(e: Entity): string {
  switch (e.type) {
    case 'repo':
      return `REPO#${e.id}`;
    case 'issue':
      return `ISSUE#${issueSkSuffix(e.id)}`;
    case 'pull_request':
      return `PR#${issueSkSuffix(e.id)}`;
    case 'task':
      return `TASK#${e.id}`;
    case 'user':
      return `USER#${e.id}`;
    case 'label':
      return `LABEL#${e.id}`;
    case 'milestone':
      return `MILESTONE#${e.id}`;
    case 'comment': {
      // id: owner/name#123#cid
      const [repoAndNum, cid] = splitLast(e.id, '#');
      return `COMMENT#${issueSkSuffix(repoAndNum)}#${cid}`;
    }
    case 'commit':
      return `COMMIT#${e.id.replace('@', '#')}`;
    case 'release':
      return `RELEASE#${e.id.replace('@', '#')}`;
    case 'check_run':
      return `CHECK#${e.id.replace('@', '#')}`;
    case 'attachment': {
      const d = e.data as { parent?: string };
      const parent = d.parent ?? 'UNKNOWN#0';
      const parts = parent.split('#');
      // parent is ISSUE#repo#num or PR#repo#num or COMMENT#repo#num#cid
      const repo = parts[1] ?? 'unknown';
      const num = parts[2] ?? '00000000';
      return `ATTACH#${repo}#${num}#${e.id}`;
    }
  }
}

/** owner/name#123 -> owner/name#00000123 */
function issueSkSuffix(id: string): string {
  const [repo, num] = splitLast(id, '#');
  return `${repo}#${padNum(Number(num))}`;
}

function splitLast(s: string, sep: string): [string, string] {
  const i = s.lastIndexOf(sep);
  if (i < 0) return [s, ''];
  return [s.slice(0, i), s.slice(i + 1)];
}

export function issueSk(repo: string, number: number): string {
  return `ISSUE#${repo}#${padNum(number)}`;
}

export function prSk(repo: string, number: number): string {
  return `PR#${repo}#${padNum(number)}`;
}
