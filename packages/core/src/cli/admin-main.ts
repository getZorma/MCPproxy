// Development entry point of the operator commands (`pnpm admin-recover <username>`), run by
// Node directly from the sources. The image bundles docker/admin.mjs instead.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createDb, createPool } from '@zorma/db';
import { ConfigError, getConfig } from '@zorma/shared';
import { runAdminCommand } from './admin.ts';

const envFile = fileURLToPath(new URL('../../../../.env', import.meta.url));
if (!process.env.DATABASE_URL && existsSync(envFile)) process.loadEnvFile(envFile);
// Same default as `pnpm dev`; the command itself does not read the key.
process.env.MASTER_KEY_FILE ||= fileURLToPath(
  new URL('../../../../.data/master.key', import.meta.url),
);

let code: number;
try {
  const config = getConfig();
  const pool = createPool(config.databaseUrl, { connectionLimit: 1 });
  try {
    code = await runAdminCommand(process.argv.slice(2), {
      db: createDb(pool),
      publicBaseUrl: config.publicBaseUrl,
      out: (text) => process.stdout.write(`${text}\n`),
      err: (text) => process.stderr.write(`${text}\n`),
    });
  } finally {
    await pool.end();
  }
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : error);
  code = 1;
}
process.exit(code);
