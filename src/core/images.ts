import { createHash } from 'node:crypto';
import type { PorcelainConfig } from './config.js';
import type { Logger } from './log.js';
import type { BlobStore, Store } from './store.js';
import type { AttachmentData, Entity } from './types.js';
import { deriveEdges } from './edges.js';
import { skFor } from './util.js';

/**
 * Mirror images referenced in markdown bodies into the blob store.
 * SSRF containment: host allowlist, image/* content type, streamed size cap,
 * content-addressed keys (docs/05-security.md).
 */

export interface ImageRef {
  url: string;
  alt?: string;
}

const MD_IMAGE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const HTML_IMAGE = /<img[^>]+src=["']([^"']+)["'][^>]*>/gi;

export function extractImageRefs(markdown: string): ImageRef[] {
  const seen = new Set<string>();
  const out: ImageRef[] = [];
  let m: RegExpExecArray | null;
  MD_IMAGE.lastIndex = 0;
  while ((m = MD_IMAGE.exec(markdown)) !== null) {
    const url = m[2] ?? '';
    if (url && !seen.has(url)) {
      seen.add(url);
      out.push({ url, alt: m[1] || undefined });
    }
  }
  HTML_IMAGE.lastIndex = 0;
  while ((m = HTML_IMAGE.exec(markdown)) !== null) {
    const url = m[1] ?? '';
    if (url && !seen.has(url)) {
      seen.add(url);
      out.push({ url });
    }
  }
  return out;
}

export function attachmentId(sourceUrl: string): string {
  return createHash('sha256').update(sourceUrl, 'utf8').digest('hex');
}

function extFor(contentType: string): string {
  const map: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/svg+xml': 'svg',
    'image/avif': 'avif',
  };
  return map[contentType.split(';')[0]?.trim() ?? ''] ?? 'bin';
}

function hostAllowed(url: string, allowedHosts: string[]): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return allowedHosts.some((a) => h === a.toLowerCase());
  } catch {
    return false;
  }
}

export interface MirrorDeps {
  config: PorcelainConfig;
  store: Store;
  blobs?: BlobStore;
  log: Logger;
  fetchImpl?: typeof fetch;
}

/**
 * Mirror every image referenced by an entity's body. Idempotent per source
 * URL (content-addressed); failures are logged and never break ingestion.
 * Returns the number of newly mirrored images.
 */
export async function mirrorImagesForEntity(
  projectId: string,
  entity: Entity,
  deps: MirrorDeps,
): Promise<number> {
  const { config, store, blobs, log } = deps;
  if (!config.images.enabled || !blobs) return 0;
  if (!['issue', 'pull_request', 'comment'].includes(entity.type)) return 0;
  const body = (entity.data as { body?: string }).body;
  if (!body) return 0;

  const fetchImpl = deps.fetchImpl ?? fetch;
  const parentSk = skFor(entity);
  let mirrored = 0;

  for (const ref of extractImageRefs(body)) {
    if (!hostAllowed(ref.url, config.images.allowedHosts)) continue;
    const id = attachmentId(ref.url);
    const attachSk = `${attachSkPrefixFor(entity)}#${id}`;
    try {
      if (await store.getBySk(projectId, attachSk)) continue; // already mirrored

      const res = await fetchImpl(ref.url, { redirect: 'follow' });
      if (!res.ok) continue;
      const contentType = (res.headers.get('content-type') ?? '').split(';')[0]?.trim() ?? '';
      if (!contentType.startsWith('image/')) continue;

      const bytes = await readCapped(res, config.images.maxBytes);
      if (bytes === null) {
        log.warn('image exceeds size cap, skipped', { url: ref.url, projectId });
        continue;
      }

      const key = `${projectId}/${id}.${extFor(contentType)}`;
      await blobs.put(key, bytes, contentType);

      const data: AttachmentData = {
        sourceUrl: ref.url,
        mimeType: contentType,
        bytes: bytes.byteLength,
        storedKey: key,
        parent: parentSk,
        alt: ref.alt,
      };
      const attachment: Entity = {
        type: 'attachment',
        id,
        repo: entity.repo,
        updatedAt: entity.updatedAt,
        data: data as unknown as Record<string, unknown>,
      };
      await store.upsertEntity(projectId, attachment, deriveEdges(attachment));
      // Secondary addressable item so get_image can resolve by id alone.
      await store.setMeta(projectId, `attach:${id}`, { storedKey: key, mimeType: contentType, parent: parentSk });
      mirrored++;
    } catch (err) {
      log.warn('image mirror failed', { url: ref.url, error: String(err) });
    }
  }
  return mirrored;
}

function attachSkPrefixFor(entity: Entity): string {
  // ATTACH#<repo>#<num8> shares the issue/PR number so detail reads can
  // prefix-scan attachments next to comments.
  const sk = skFor(entity);
  const parts = sk.split('#');
  if (entity.type === 'comment') return `ATTACH#${parts[1]}#${parts[2]}`;
  return `ATTACH#${parts[1]}#${parts[2]}`;
}

async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > maxBytes) return null;
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength > maxBytes ? null : buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}
