// Bundles the server and the client into dist/ with esbuild's API (one process):
// `node scripts/bundle.mjs [server|client]`, both without an argument. Used by
// `npm run build` and `npm run verify`.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const common = {
  absWorkingDir: join(dirname(fileURLToPath(import.meta.url)), '..'),
  bundle: true,
  format: 'esm',
  logLevel: 'info',
};
const bundles = {
  server: { entryPoints: ['src/server/index.ts'], platform: 'node', target: 'node22', outdir: 'dist/server', packages: 'external' },
  client: { entryPoints: ['src/client/terminal.ts', 'src/client/session-manager.ts'], outdir: 'dist/client' },
};

const only = process.argv[2];
try {
  await Promise.all(Object.entries(bundles).map(([name, options]) => (only && only !== name ? null : build({ ...common, ...options }))));
} catch {
  // esbuild has printed the errors.
  process.exitCode = 1;
}
