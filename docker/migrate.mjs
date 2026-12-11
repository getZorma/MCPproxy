// Entry point of the bundled migration step (see docker/Dockerfile). Bundled with esbuild into
// one file, so it uses relative imports into the workspace sources.
import { ConfigError, getConfig } from '../packages/shared/src/index.ts';
import { runMigrations } from '../packages/db/src/migrate.ts';

try {
  const config = getConfig();
  await runMigrations(config.databaseUrl, {
    migrationsFolder: process.env.MIGRATIONS_FOLDER ?? '/app/migrations',
  });
  process.stdout.write('Migrations applied.\n');
} catch (error) {
  // ConfigError carries a readable message; anything else is printed without the stack of a
  // connection URL (mysql2 errors do not include the password).
  console.error(error instanceof ConfigError ? error.message : error);
  process.exit(1);
}
