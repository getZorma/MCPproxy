import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';
import { PORT, PUBLIC_ORIGIN, TLS_PORT } from './e2e/support.ts';

// Same convention as vitest.config.ts: a local .env supplies TEST_DATABASE_URL; CI sets it directly.
const rootEnv = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

// Every run gets its own database on the TEST_DATABASE_URL server: created, migrated and seeded
// by e2e/prepare-db.ts before the server starts, dropped by e2e/global-teardown.ts. The name is
// fixed in the environment here, so the worker processes (which re-read this file) agree on it.
if (!process.env.TEST_DATABASE_URL) {
  throw new Error('The browser tests need TEST_DATABASE_URL (a user that may create databases)');
}
process.env.ZORMA_E2E_DATABASE ??= `zorma_e2e_${Date.now().toString(36)}`;
const e2eDatabaseUrl = (() => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${process.env.ZORMA_E2E_DATABASE}`;
  return url.toString();
})();
/** Created on first use; the test process reads the same key to seal instance secrets. */
process.env.ZORMA_E2E_MASTER_KEY_FILE ??= fileURLToPath(
  new URL('../../.data/e2e-master.key', import.meta.url),
);
/**
 * The app is configured with an https public origin (required in production). Browsers reach it
 * through the TLS front (`e2e/tls-front.ts`, the reverse proxy of these tests) under the name
 * `zorma.test`, which Chromium maps to loopback; API-style requests go to the plain-http listener
 * directly and send the public name as the Host header.
 */
export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI
    ? [['github'], ['html', { open: 'never', outputFolder: '../../playwright-report' }]]
    : [['list']],
  outputDir: '../../test-results',
  // Generous limits: the suite runs next to other builds on shared machines and CI runners, and
  // nothing here waits for a fixed time, so a longer limit only costs time when something fails.
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    baseURL: PUBLIC_ORIGIN,
    ignoreHTTPSErrors: true,
    trace: 'retain-on-failure',
    launchOptions: { args: [`--host-resolver-rules=MAP zorma.test 127.0.0.1`] },
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  globalTeardown: './e2e/global-teardown.ts',
  // Serves the output of `pnpm build` (the standalone server), exactly as the container does,
  // after preparing the run's database (migrations, first admin).
  webServer: [
    {
      command: 'node e2e/prepare-db.ts && node .next/standalone/apps/web/server.js',
      url: `http://127.0.0.1:${PORT}/api/health/live`,
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        NODE_ENV: 'production',
        PORT: String(PORT),
        HOSTNAME: '127.0.0.1',
        NEXT_TELEMETRY_DISABLED: '1',
        DATABASE_URL: e2eDatabaseUrl,
        TEST_DATABASE_URL: process.env.TEST_DATABASE_URL,
        ZORMA_E2E_DATABASE: process.env.ZORMA_E2E_DATABASE,
        PUBLIC_BASE_URL: PUBLIC_ORIGIN,
        MASTER_KEY_FILE: process.env.ZORMA_E2E_MASTER_KEY_FILE,
        TRUSTED_PROXY_HOPS: '1',
        MCP_ALLOWED_ORIGINS: '',
        ADMIN_ALLOWED_CIDRS: '',
      },
    },
    {
      command: `node e2e/tls-front.ts ${TLS_PORT} ${PORT}`,
      url: `https://127.0.0.1:${TLS_PORT}/api/health/live`,
      ignoreHTTPSErrors: true,
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
