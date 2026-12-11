import type { InstanceId } from '@zorma/shared';
import { describe, expect, it } from 'vitest';
import { ClientCache } from './client-cache.ts';
import { createDemoConnector, FakeSecretBox } from './testing.ts';
import type { GatewayInstance } from './types.ts';

async function fixture() {
  const box = new FakeSecretBox();
  const demo = createDemoConnector();
  const id = '0190b2c4-0000-7000-8000-000000000001' as InstanceId;
  const instance: GatewayInstance = {
    id,
    slug: 'demo-one',
    connectorType: 'demo',
    enabled: true,
    deleted: false,
    revision: 1,
    config: { label: 'one', revision: 1 },
    sealedSecrets: await box.sealJson(id, { apiToken: 't' }),
    tls: { mode: 'system' },
    disabledTools: [],
  };
  return { box, demo, instance };
}

describe('ClientCache', () => {
  it('builds once for concurrent callers and reuses the client', async () => {
    const { box, demo, instance } = await fixture();
    const cache = new ClientCache();
    const leases = await Promise.all(
      [1, 2, 3].map(() => cache.acquire(instance, demo.connector, box)),
    );
    expect(new Set(leases.map((l) => l.client)).size).toBe(1);
    expect(demo.events.created).toHaveLength(1);
    // Opened with the AAD the instance service seals with (`instanceSecretAad` in @zorma/core).
    expect(box.opened).toEqual([`instance:${instance.id}`]);
    leases.forEach((l) => l.release());
    await cache.close();
    expect(demo.events.disposed).toHaveLength(1);
  });

  it('does not cache failed builds', async () => {
    const { box, demo, instance } = await fixture();
    const cache = new ClientCache();
    const broken = { ...instance, config: { label: 42 } };
    await expect(cache.acquire(broken, demo.connector, box)).rejects.toThrow();
    expect(cache.size).toBe(0);
    const lease = await cache.acquire(instance, demo.connector, box);
    expect(lease.client).toMatchObject({ label: 'one' });
    await cache.close();
  });

  it('keeps a newer client when an older revision is read afterwards', async () => {
    const { box, demo, instance } = await fixture();
    const cache = new ClientCache({ drainMs: 0 });
    (
      await cache.acquire(
        { ...instance, revision: 2, config: { label: 'two' } },
        demo.connector,
        box,
      )
    ).release();
    const lease = await cache.acquire(instance, demo.connector, box);
    expect(lease.client).toMatchObject({ label: 'two' });
    await cache.close();
  });

  it('waits for in-flight calls before disposing a replaced client', async () => {
    const { box, demo, instance } = await fixture();
    const cache = new ClientCache({ drainMs: 1 });
    const old = await cache.acquire(instance, demo.connector, box);
    (await cache.acquire({ ...instance, revision: 2 }, demo.connector, box)).release();
    await new Promise((r) => setTimeout(r, 20));
    expect(demo.events.disposed).toHaveLength(0);
    old.release();
    await expect.poll(() => demo.events.disposed.length).toBe(1);
    await cache.close();
  });

  it('evicts idle clients', async () => {
    const { box, demo, instance } = await fixture();
    let now = 0;
    const cache = new ClientCache({ idleMs: 1000, now: () => now });
    const lease = await cache.acquire(instance, demo.connector, box);
    now = 5000;
    cache.sweep();
    expect(cache.size).toBe(1); // still leased
    lease.release();
    now = 5500;
    cache.sweep();
    expect(cache.size).toBe(1); // used 500 ms ago
    now = 7000;
    cache.sweep();
    expect(cache.size).toBe(0);
    await expect.poll(() => demo.events.disposed.length).toBe(1);
    await cache.close();
  });
});
