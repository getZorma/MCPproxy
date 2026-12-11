import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runMigrations } from './migrate.ts';
import { databaseUrlFromEnv } from './pool.ts';

const envFile = fileURLToPath(new URL('../../../.env', import.meta.url));
if (!process.env.DATABASE_URL && existsSync(envFile)) process.loadEnvFile(envFile);

await runMigrations(databaseUrlFromEnv());
console.log('Migrations applied.');
