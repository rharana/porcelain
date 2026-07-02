import { readFile } from 'node:fs/promises';
import { z } from 'zod';

const secretRef = z
  .string()
  .regex(/^(env|file|ssm|literal):/, 'must be env:NAME, file:/path, ssm:/name or literal:value');

const repoFullName = z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'expected owner/name');

const projectSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, 'lowercase slug'),
  name: z.string().min(1),
  repos: z.array(repoFullName).min(1),
  projectsV2: z.array(z.object({ owner: z.string(), number: z.number().int().positive() })).default([]),
  /** Overrides the deployment-level webhook secret for this project's repos. */
  webhookSecretRef: secretRef.optional(),
  tasks: z.object({ includeIssues: z.boolean().default(false) }).default({}),
});

const storeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('sqlite'), path: z.string().default('./data/porcelain.db') }),
  z.object({ kind: z.literal('dynamo'), table: z.string(), region: z.string().optional() }),
  z.object({ kind: z.literal('memory') }),
]);

const blobSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('fs'), dir: z.string().default('./data/images') }),
  z.object({ kind: z.literal('s3'), bucket: z.string(), prefix: z.string().default('') }),
  z.object({ kind: z.literal('memory') }),
  z.object({ kind: z.literal('none') }),
]);

const githubAuthSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pat'), tokenRef: secretRef }),
  z.object({
    kind: z.literal('app'),
    appId: z.union([z.string(), z.number()]),
    installationId: z.union([z.string(), z.number()]).optional(),
    privateKeyRef: secretRef,
  }),
]);

export const configSchema = z.object({
  webhook: z.object({ secretRef: secretRef.optional() }).default({}),
  github: z
    .object({
      apiBase: z.string().url().default('https://api.github.com'),
      auth: githubAuthSchema.optional(),
    })
    .default({}),
  images: z
    .object({
      enabled: z.boolean().default(true),
      maxBytes: z.number().int().positive().default(5 * 1024 * 1024),
      allowedHosts: z
        .array(z.string())
        .default([
          'user-images.githubusercontent.com',
          'private-user-images.githubusercontent.com',
          'github.com',
          'avatars.githubusercontent.com',
          'camo.githubusercontent.com',
        ]),
      /** Cap of mirrored images per backfilled repository. */
      backfillLimit: z.number().int().nonnegative().default(100),
    })
    .default({}),
  events: z
    .object({
      ttlDays: z.number().positive().default(30),
      maxPayloadBytes: z.number().int().positive().default(200 * 1024),
    })
    .default({}),
  backfill: z
    .object({
      /** Pages of 100 per listing resource per repo. */
      maxPages: z.number().int().positive().default(10),
      commitPages: z.number().int().nonnegative().default(2),
      /** Open PRs that get reviews/files/checks detail. */
      prDetailLimit: z.number().int().nonnegative().default(30),
    })
    .default({}),
  projects: z.array(projectSchema).min(1),
  apiKeys: z
    .array(
      z.object({
        id: z.string().min(1),
        hash: z.string().regex(/^[0-9a-f]{64}$/, 'sha256 hex'),
        projects: z.array(z.string()).default(['*']),
      }),
    )
    .default([]),
  store: storeSchema.optional(),
  blobs: blobSchema.optional(),
});

export type PorcelainConfig = z.infer<typeof configSchema>;
export type ProjectConfig = PorcelainConfig['projects'][number];
export type StoreConfig = NonNullable<PorcelainConfig['store']>;
export type BlobConfig = NonNullable<PorcelainConfig['blobs']>;

export function parseConfig(raw: unknown): PorcelainConfig {
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`invalid porcelain configuration:\n${detail}`);
  }
  const cfg = parsed.data;
  const ids = new Set<string>();
  for (const p of cfg.projects) {
    if (ids.has(p.id)) throw new Error(`invalid porcelain configuration: duplicate project id "${p.id}"`);
    ids.add(p.id);
  }
  return cfg;
}

/**
 * Load configuration from, in order of precedence:
 *   explicit path argument, PORCELAIN_CONFIG_JSON, PORCELAIN_CONFIG_PATH,
 *   PORCELAIN_CONFIG_SSM (parameter name).
 */
export async function loadConfig(explicitPath?: string): Promise<PorcelainConfig> {
  if (explicitPath) {
    return parseConfig(JSON.parse(await readFile(explicitPath, 'utf8')));
  }
  const inline = process.env['PORCELAIN_CONFIG_JSON'];
  if (inline) return parseConfig(JSON.parse(inline));

  const path = process.env['PORCELAIN_CONFIG_PATH'];
  if (path) return parseConfig(JSON.parse(await readFile(path, 'utf8')));

  const ssmName = process.env['PORCELAIN_CONFIG_SSM'];
  if (ssmName) {
    const { resolveSecretRef } = await import('./secrets.js');
    return parseConfig(JSON.parse(await resolveSecretRef(`ssm:${ssmName}`)));
  }
  throw new Error(
    'no configuration source: set PORCELAIN_CONFIG_PATH, PORCELAIN_CONFIG_JSON or PORCELAIN_CONFIG_SSM',
  );
}

export function getProject(config: PorcelainConfig, projectId: string): ProjectConfig | undefined {
  return config.projects.find((p) => p.id === projectId);
}

/** Projects that contain a repository (a repo may belong to several). */
export function projectsForRepo(config: PorcelainConfig, repoFullNameStr: string): ProjectConfig[] {
  const lower = repoFullNameStr.toLowerCase();
  return config.projects.filter((p) => p.repos.some((r) => r.toLowerCase() === lower));
}

/** Projects that watch a given Projects v2 board owner (org or user login). */
export function projectsForV2Owner(config: PorcelainConfig, owner: string): ProjectConfig[] {
  const lower = owner.toLowerCase();
  return config.projects.filter((p) => p.projectsV2.some((b) => b.owner.toLowerCase() === lower));
}

/** All candidate webhook secrets for a delivery from the given projects. */
export async function webhookSecretsFor(
  config: PorcelainConfig,
  projects: ProjectConfig[],
): Promise<string[]> {
  const { resolveSecretRef } = await import('./secrets.js');
  const refs = new Set<string>();
  if (config.webhook.secretRef) refs.add(config.webhook.secretRef);
  for (const p of projects) if (p.webhookSecretRef) refs.add(p.webhookSecretRef);
  const secrets: string[] = [];
  for (const ref of refs) secrets.push(await resolveSecretRef(ref));
  return secrets;
}
