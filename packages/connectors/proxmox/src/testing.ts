/**
 * Test helpers for the Proxmox connector: an in-process fake PVE HTTPS server and a client bound
 * to it. Import from `@zorma/connector-proxmox/testing` in tests only.
 */
import type { UpstreamTls } from '@zorma/connector-sdk';
import { ProxmoxClient } from './client.ts';
import type { ProxmoxClientOptions } from './client.ts';
import { FAKE_TOKEN_ID, FAKE_TOKEN_SECRET } from './testing/fake-pve.ts';
import type { FakePve } from './testing/fake-pve.ts';

export * from './testing/fake-pve.ts';

/** Instance config + secrets that point at a fake server (for `createClient` / the gateway). */
export function fakeInstance(fake: FakePve, mode: UpstreamTls['mode'] = 'custom_ca') {
  return {
    config: { baseUrl: fake.url },
    secrets: { tokenId: FAKE_TOKEN_ID, tokenSecret: FAKE_TOKEN_SECRET },
    tls: fake.tls(mode),
  };
}

/** A `ProxmoxClient` for a fake server with fast task polling. */
export function createFakeClient(
  fake: FakePve,
  options: Partial<ProxmoxClientOptions> = {},
): ProxmoxClient {
  return new ProxmoxClient({
    baseUrl: fake.url,
    tokenId: FAKE_TOKEN_ID,
    tokenSecret: FAKE_TOKEN_SECRET,
    tls: fake.tls('custom_ca'),
    taskPollIntervalsMs: [10, 20, 40],
    ...options,
  });
}
