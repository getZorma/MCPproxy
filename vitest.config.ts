import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// Local runs pick up TEST_DATABASE_URL from .env; CI sets it in the environment.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  test: {
    include: [
      'packages/**/src/**/*.test.ts',
      'apps/web/**/*.test.ts',
      'deploy/*/test/**/*.test.ts',
    ],
    exclude: ['**/node_modules/**', '**/.next/**'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
