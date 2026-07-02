import { loadConfig } from '../core/config.js';
import { githubClientFromConfig } from '../core/github.js';
import type { IngestDeps } from '../core/ingest.js';
import { createLogger } from '../core/log.js';
import { createBlobStore, createStore, resolveBlobConfig, resolveStoreConfig } from '../stores/index.js';

/**
 * Shared bootstrap for every executable: load and validate configuration,
 * select adapters, connect GitHub credentials if configured.
 */
export async function buildRuntime(configPath?: string): Promise<IngestDeps> {
  const log = createLogger(process.env['PORCELAIN_LOG_LEVEL']);
  const config = await loadConfig(configPath);

  const store = await createStore(resolveStoreConfig(config));
  await store.init();
  const blobs = await createBlobStore(resolveBlobConfig(config));
  const github = await githubClientFromConfig(config);

  log.info('porcelain runtime ready', {
    projects: config.projects.map((p) => p.id),
    store: resolveStoreConfig(config).kind,
    blobs: resolveBlobConfig(config).kind,
    github: config.github.auth?.kind ?? 'none',
  });
  return { config, store, blobs, github, log };
}
