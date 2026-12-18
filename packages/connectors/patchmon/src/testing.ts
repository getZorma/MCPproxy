/**
 * Test helpers for the PatchMon connector: an in-process fake PatchMon HTTPS server and a client
 * bound to it. Import from `@zorma/connector-patchmon/testing` in tests only.
 */
import type { UpstreamTls } from '@zorma/connector-sdk';
import { PatchMonClient } from './client.ts';
import type { PatchMonClientOptions } from './client.ts';
import type { FakePatchMon } from './testing/fake-patchmon.ts';

export * from './testing/fake-patchmon.ts';

/** Instance config + secrets that point at a fake server (for `createClient` / the gateway). */
export function fakeInstance(fake: FakePatchMon, mode: UpstreamTls['mode'] = 'custom_ca') {
  return {
    config: { baseUrl: fake.url, tokenKey: fake.tokenKey },
    secrets: { tokenSecret: fake.tokenSecret },
    tls: fake.tls(mode),
  };
}

/** A `PatchMonClient` for a fake server. */
export function createFakeClient(
  fake: FakePatchMon,
  options: Partial<PatchMonClientOptions> = {},
): PatchMonClient {
  return new PatchMonClient({
    baseUrl: fake.url,
    tokenKey: fake.tokenKey,
    tokenSecret: fake.tokenSecret,
    tls: fake.tls('custom_ca'),
    ...options,
  });
}
