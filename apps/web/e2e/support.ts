export const PORT = 3108;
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
