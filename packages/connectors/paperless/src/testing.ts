/**
 * Test helpers for the Paperless-ngx connector: an in-process fake Paperless-ngx HTTPS server and a
 * client bound to it. Import from `@zorma/connector-paperless/testing` in tests only.
 */
import type { UpstreamTls } from '@zorma/connector-sdk';
import { PaperlessClient } from './client.ts';
import type { PaperlessClientOptions } from './client.ts';
import { FAKE_API_TOKEN } from './testing/fake-paperless.ts';
import type { FakePaperless } from './testing/fake-paperless.ts';

export * from './testing/fake-paperless.ts';

/** Instance config + secrets that point at a fake server (for `createClient` / the gateway). */
export function fakeInstance(fake: FakePaperless, mode: UpstreamTls['mode'] = 'custom_ca') {
  return {
    config: { baseUrl: fake.url },
    secrets: { apiToken: FAKE_API_TOKEN },
    tls: fake.tls(mode),
  };
}

/** A `PaperlessClient` for a fake server with fast task polling. */
export function createFakeClient(
  fake: FakePaperless,
  options: Partial<PaperlessClientOptions> = {},
): PaperlessClient {
  return new PaperlessClient({
    baseUrl: fake.url,
    apiToken: FAKE_API_TOKEN,
    tls: fake.tls('custom_ca'),
    taskPollIntervalsMs: [10, 20, 40],
    ...options,
  });
}
