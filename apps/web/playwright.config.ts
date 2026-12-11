import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

// Same convention as vitest.config.ts: a local .env supplies DATABASE_URL; CI sets it directly.
const rootEnv = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

/** Fixed port for the production server under test. */
const PORT = 3108;
/**
 * The app is configured with an https public origin (required in production) and addressed
 * through this name. Chromium maps it to loopback; API-style requests send it as the Host header.
 * No proxy sits in between, so these tests use the plain-http listener directly.
 */
const PUBLIC_HOST = `zorma.test:${PORT}`;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI
    ? [['github'], ['html', { open: 'never', outputFolder: '../../playwright-report' }]]
    : [['list']],
  outputDir: '../../test-results',
  use: {
    baseURL: `http://${PUBLIC_HOST}`,
    trace: 'retain-on-failure',
    launchOptions: { args: [`--host-resolver-rules=MAP zorma.test 127.0.0.1`] },
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  // Serves the output of `pnpm build` (the standalone server), exactly as the container does.
  webServer: {
    command: 'node .next/standalone/apps/web/server.js',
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
      DATABASE_URL: process.env.DATABASE_URL ?? '',
      PUBLIC_BASE_URL: `https://${PUBLIC_HOST}`,
      MASTER_KEY_FILE: process.env.MASTER_KEY_FILE ?? './.data/master.key',
      TRUSTED_PROXY_HOPS: '1',
      MCP_ALLOWED_ORIGINS: '',
      ADMIN_ALLOWED_CIDRS: '',
    },
  },
});
