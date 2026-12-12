// Operator commands in the image (bundled with esbuild, see docker/Dockerfile):
//   docker compose -f compose.prod.yaml exec app node /app/admin.mjs admin-recover <username>
// Uses the container's environment (DATABASE_URL, PUBLIC_BASE_URL). Output goes to the terminal
// of whoever runs it, not to the server log.
import { ConfigError, getConfig } from '../packages/shared/src/index.ts';
import { createDb, createPool } from '../packages/db/src/index.ts';
import { runAdminCommand } from '../packages/core/src/cli/admin.ts';

let code;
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
