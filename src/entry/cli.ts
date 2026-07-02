import { parseArgs } from 'node:util';
import { generateApiKey, hashApiKey } from '../core/auth.js';
import { backfillProject } from '../core/backfill.js';
import { loadConfig } from '../core/config.js';
import { buildRuntime } from './runtime.js';
import { createHttpServer } from './serve.js';

const USAGE = `porcelain <command>

Commands:
  serve                          Start the self-hosted server (webhook + MCP)
  validate [--config path]       Validate configuration and exit
  backfill <project> [--repo owner/name] [--force] [--config path]
                                 Bootstrap the mirror from the GitHub API
  gen-key [--id name] [--projects a,b]
                                 Generate an API key and its config entry
  hash-key <key>                 Print the sha256 hash of an existing key

Configuration source: --config, PORCELAIN_CONFIG_PATH, PORCELAIN_CONFIG_JSON
or PORCELAIN_CONFIG_SSM.`;

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'serve': {
      const deps = await buildRuntime(flag(rest, 'config'));
      const port = Number(process.env['PORT'] ?? 8737);
      createHttpServer(deps).listen(port, () => deps.log.info('listening', { port }));
      return -1; // keep running
    }

    case 'validate': {
      const config = await loadConfig(flag(rest, 'config'));
      console.log(
        JSON.stringify(
          {
            ok: true,
            projects: config.projects.map((p) => ({ id: p.id, repos: p.repos.length, boards: p.projectsV2.length })),
            apiKeys: config.apiKeys.map((k) => ({ id: k.id, projects: k.projects })),
            github: config.github.auth?.kind ?? 'none',
          },
          null,
          2,
        ),
      );
      return 0;
    }

    case 'backfill': {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          repo: { type: 'string' },
          force: { type: 'boolean' },
          config: { type: 'string' },
        },
        allowPositionals: true,
      });
      const projectId = positionals[0];
      if (!projectId) {
        console.error('usage: porcelain backfill <project> [--repo owner/name] [--force]');
        return 2;
      }
      const deps = await buildRuntime(values.config);
      const report = await backfillProject(projectId, deps, { repo: values.repo, force: values.force });
      console.log(JSON.stringify(report, null, 2));
      await deps.store.close?.();
      return 0;
    }

    case 'gen-key': {
      const { values } = parseArgs({
        args: rest,
        options: { id: { type: 'string' }, projects: { type: 'string' } },
      });
      const key = generateApiKey();
      const entry = {
        id: values.id ?? `key-${Date.now()}`,
        hash: hashApiKey(key),
        projects: values.projects ? values.projects.split(',').map((s) => s.trim()) : ['*'],
      };
      console.log('API key (shown once, store it now):');
      console.log(`  ${key}`);
      console.log('Add this entry to apiKeys[] in your configuration:');
      console.log(JSON.stringify(entry, null, 2));
      return 0;
    }

    case 'hash-key': {
      const key = rest[0];
      if (!key) {
        console.error('usage: porcelain hash-key <key>');
        return 2;
      }
      console.log(hashApiKey(key));
      return 0;
    }

    default:
      console.log(USAGE);
      return command ? 2 : 0;
  }
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

const invoked = process.argv[1]?.replace(/\\/g, '/');
if (invoked && (invoked.endsWith('/cli.ts') || invoked.endsWith('/cli.js') || invoked.endsWith('/porcelain'))) {
  main(process.argv.slice(2))
    .then((code) => {
      if (code >= 0) process.exit(code);
    })
    .catch((err) => {
      console.error(String(err));
      process.exit(1);
    });
}
