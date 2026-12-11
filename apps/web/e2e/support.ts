/** Port of the production server under test (`E2E_PORT`, default 3108). */
export const PORT = Number(process.env.E2E_PORT ?? 3108);
/** Public host the app is configured with (see playwright.config.ts). */
export const PUBLIC_HOST = `zorma.test:${PORT}`;
export const PUBLIC_ORIGIN = `https://${PUBLIC_HOST}`;
/** Where the server really listens; requests carry the public Host explicitly. */
export const DIRECT = `http://127.0.0.1:${PORT}`;

/** Headers a correctly configured reverse proxy would send. */
export const proxied = (extra: Record<string, string> = {}): Record<string, string> => ({
  Host: PUBLIC_HOST,
  'X-Forwarded-For': '203.0.113.7',
  ...extra,
});

/** The admin `e2e/prepare-db.ts` seeds, so the app is past first-run setup. */
export const E2E_ADMIN = { username: 'e2e-admin', password: 'e2e admin password 4711' };
