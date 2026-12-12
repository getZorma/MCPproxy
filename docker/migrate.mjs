// Entry point of the bundled migration step (see docker/Dockerfile). Bundled with esbuild into
// one file, so it uses relative imports into the workspace sources.
//
// Runs before the server on every container start: validates the configuration, applies pending
// migrations, then applies the master-key rule. The container never generates a key: a missing
// MASTER_KEY_FILE is refused, naming the key id the stored data expects when there is any.
import { ConfigError, getConfig } from '../packages/shared/src/index.ts';
import { runMigrations } from '../packages/db/src/migrate.ts';
import { createDb, createPool } from '../packages/db/src/index.ts';
import { describeMasterKeyRefusal, prepareMasterKey } from '../packages/core/src/master-key.ts';

let exitCode = 0;
try {
  const config = getConfig();
  await runMigrations(config.databaseUrl, {
    migrationsFolder: process.env.MIGRATIONS_FOLDER ?? '/app/migrations',
  });
  process.stdout.write('Migrations applied.\n');

  const pool = createPool(config.databaseUrl, { connectionLimit: 1 });
  try {
    const prepared = await prepareMasterKey(createDb(pool), config.masterKeyFile, {
      allowGenerate: false,
    });
    if (!prepared.ok) {
      console.error(describeMasterKeyRefusal(prepared));
      exitCode = 1;
    }
  } finally {
    await pool.end();
  }
} catch (error) {
  // ConfigError carries a readable message; anything else is printed without the stack of a
  // connection URL (mysql2 errors do not include the password).
  console.error(error instanceof ConfigError ? error.message : error);
  exitCode = 1;
}
process.exit(exitCode);
