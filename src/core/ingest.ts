import type { PorcelainConfig, ProjectConfig } from './config.js';
import { projectsForRepo, projectsForV2Owner, webhookSecretsFor } from './config.js';
import { deriveEdges } from './edges.js';
import type { GitHubClient } from './github.js';
import { verifyWebhookSignature } from './hmac.js';
import { mirrorImagesForEntity } from './images.js';
import type { Logger } from './log.js';
import { normalizeEvent } from './normalize.js';
import type { BlobStore, EventRecord, Store } from './store.js';
import type { Entity } from './types.js';
import { nowIso, skFor, truncateUtf8 } from './util.js';

export interface IngestDeps {
  config: PorcelainConfig;
  store: Store;
  blobs?: BlobStore;
  github?: GitHubClient;
  log: Logger;
  fetchImpl?: typeof fetch;
}

export interface WebhookRequest {
  headers: Record<string, string | undefined>;
  rawBody: Buffer;
}

export interface WebhookResponse {
  status: number;
  body: Record<string, unknown>;
}

/**
 * The ingestion pipeline: route to projects, verify HMAC, dedupe by delivery
 * GUID, normalize, upsert per project, mirror images, record the audit event.
 */
export async function handleWebhookDelivery(
  req: WebhookRequest,
  deps: IngestDeps,
): Promise<WebhookResponse> {
  const { config, store, log } = deps;
  const event = req.headers['x-github-event'];
  const guid = req.headers['x-github-delivery'];
  if (!event || !guid) return { status: 400, body: { error: 'missing GitHub webhook headers' } };

  let payload: Record<string, any>;
  try {
    payload = JSON.parse(req.rawBody.toString('utf8'));
  } catch {
    return { status: 400, body: { error: 'invalid JSON body' } };
  }

  const projects = routeProjects(config, event, payload);
  if (projects.length === 0) {
    return { status: 202, body: { status: 'ignored', reason: 'repository not in any project' } };
  }

  const secrets = await webhookSecretsFor(config, projects);
  if (!verifyWebhookSignature(req.rawBody, req.headers['x-hub-signature-256'], secrets)) {
    log.warn('webhook signature verification failed', { guid, event });
    return { status: 401, body: { error: 'signature verification failed' } };
  }

  const ttlSeconds = Math.round(config.events.ttlDays * 86400);
  if (!(await store.recordDelivery(guid, ttlSeconds))) {
    return { status: 200, body: { status: 'duplicate', guid } };
  }

  const receivedAt = nowIso();
  const summary: string[] = [];
  let ignored = true;

  for (const project of projects) {
    const result = await normalizeEvent(event, payload, {
      receivedAt,
      lookup: (sk) => store.getBySk(project.id, sk),
      enrichTask: deps.github ? (nodeId) => deps.github!.enrichProjectV2Item(nodeId) : undefined,
    });
    if (result.ignored) continue;
    ignored = false;

    const applied = await applyEntities(project.id, result.entities, result.deletes, deps);
    summary.push(...applied.map((s) => `${project.id}:${s}`));
  }

  await recordEvent(projects, { event, guid, payload, receivedAt, summary }, deps);

  return {
    status: ignored ? 202 : 200,
    body: { status: ignored ? 'ignored' : 'processed', guid, changes: summary.length },
  };
}

/** Shared by webhook ingestion and backfill. Returns applied change labels. */
export async function applyEntities(
  projectId: string,
  entities: Entity[],
  deletes: string[],
  deps: IngestDeps,
): Promise<string[]> {
  const applied: string[] = [];
  for (const entity of entities) {
    const ok = await deps.store.upsertEntity(projectId, entity, deriveEdges(entity));
    if (ok) {
      applied.push(`upsert ${skFor(entity)}`);
      await mirrorImagesForEntity(projectId, entity, deps);
    }
  }
  for (const sk of deletes) {
    await deps.store.deleteEntity(projectId, sk);
    applied.push(`delete ${sk}`);
  }
  return applied;
}

function routeProjects(
  config: PorcelainConfig,
  event: string,
  payload: Record<string, any>,
): ProjectConfig[] {
  const repoFullName = payload?.repository?.full_name as string | undefined;
  if (repoFullName) return projectsForRepo(config, repoFullName);
  // Projects v2 events carry no repository; route by board owner.
  if (event.startsWith('projects_v2')) {
    const owner = payload?.organization?.login ?? payload?.sender?.login;
    if (owner) return projectsForV2Owner(config, owner);
  }
  return [];
}

async function recordEvent(
  projects: ProjectConfig[],
  info: {
    event: string;
    guid: string;
    payload: Record<string, any>;
    receivedAt: string;
    summary: string[];
  },
  deps: IngestDeps,
): Promise<void> {
  const ttlSeconds = Math.round(deps.config.events.ttlDays * 86400);
  const raw = JSON.stringify(info.payload);
  const { text, truncated } = truncateUtf8(raw, deps.config.events.maxPayloadBytes);
  const record: EventRecord = {
    guid: info.guid,
    event: info.event,
    action: info.payload?.action,
    repo: info.payload?.repository?.full_name,
    receivedAt: info.receivedAt,
    payload: truncated ? text : info.payload,
    truncated,
    summary: info.summary,
  };
  for (const p of projects) {
    await deps.store.putEvent(p.id, record, ttlSeconds);
  }
}
