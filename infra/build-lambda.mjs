// Bundle the two Lambda entrypoints with esbuild. The AWS SDK v3 is provided
// by the nodejs22.x runtime, so it stays external and the artifacts stay small.
import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';

const targets = [
  { entry: 'src/entry/lambda-webhook.ts', outdir: 'dist/lambda/webhook' },
  { entry: 'src/entry/lambda-mcp.ts', outdir: 'dist/lambda/mcp' },
];

for (const t of targets) {
  await mkdir(t.outdir, { recursive: true });
  await build({
    entryPoints: [t.entry],
    outfile: `${t.outdir}/index.mjs`,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    external: ['@aws-sdk/*', 'node:*'],
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
    minify: false,
    sourcemap: false,
    logLevel: 'warning',
  });
  // Ensure the runtime treats the artifact as ESM regardless of zip context.
  await writeFile(`${t.outdir}/package.json`, JSON.stringify({ type: 'module' }) + '\n');
  console.log(`built ${t.outdir}/index.mjs`);
}
