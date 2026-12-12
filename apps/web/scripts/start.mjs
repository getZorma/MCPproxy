// `pnpm start`: runs the standalone build locally with the repository's .env, as `next dev` does.
// MASTER_KEY_FILE must be absolute (the server changes its working directory); unless it is set,
// the key in <repo>/.data/ is used and created on first start.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const rootEnv = fileURLToPath(new URL('../../../.env', import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);
process.env.MASTER_KEY_FILE ||= fileURLToPath(
  new URL('../../../.data/master.key', import.meta.url),
);

await import('../.next/standalone/apps/web/server.js');
