import { afterEach, describe, expect, it } from 'vitest';
import type { ProbeResult } from '@zorma/connector-sdk';
import { patchmonConnector } from './index.ts';
import { fakeInstance, startFakePatchMon } from './testing.ts';
import type { FakePatchMon, FakePatchMonOptions } from './testing.ts';

let fake: FakePatchMon;
afterEach(async () => {
  await fake.close();
});

async function probeWith(
  opts: FakePatchMonOptions = {},
  mode: Parameters<typeof fakeInstance>[1] = 'custom_ca',
  secrets?: { tokenSecret: string },
): Promise<ProbeResult> {
  fake = await startFakePatchMon(opts);
  const inst = fakeInstance(fake, mode);
  const client = await patchmonConnector.createClient(
    inst.config,
    secrets ?? inst.secrets,
    inst.tls,
  );
  try {
    return await patchmonConnector.testConnection(client, AbortSignal.timeout(10_000));
  } finally {
    await patchmonConnector.disposeClient!(client);
  }
}

const byTool = (r: ProbeResult) =>
  Object.fromEntries((r.capabilities ?? []).map((c) => [c.tool, c.status]));

describe('testConnection', () => {
  it('connects a read-only key and reports facts and capabilities', async () => {
    const r = await probeWith();
    expect(r.ok, r.message).toBe(true);
    expect(r.steps!.map((s) => [s.name, s.status])).toEqual([
      ['authentication', 'ok'],
      ['delete_scope', 'ok'],
    ]);
    expect(r.facts).toMatchObject({
      hosts_total: 4,
      hosts_security_required: 2,
      hosts_needing_updates: 3,
      hosts_needs_reboot: 1,
      scope_host_get: true,
      scope_host_delete: false,
    });
    expect(byTool(r)).toMatchObject({
      patchmon_host_list: 'allowed',
      patchmon_host_packages: 'allowed',
      patchmon_host_delete: 'denied',
    });
    expect(r.capabilities!.find((c) => c.tool === 'patchmon_host_delete')!.missing).toEqual([
      'host:delete',
    ]);
    expect(r.certificate?.fingerprintSha256).toBe(fake.fingerprintSha256);
    expect(r.message).toContain('4 hosts');
    expect(r.message).toContain('6 of 7 tools');
    expect(r.warnings!.map((w) => w.code)).toEqual([]);
  });

  it('finds the delete scope without deleting anything', async () => {
    const r = await probeWith({ scopes: { host: ['get', 'delete'] } });
    expect(r.ok).toBe(true);
    expect(byTool(r).patchmon_host_delete).toBe('allowed');
    expect(r.warnings!.map((w) => w.code)).toContain('delete_scope');
    expect(fake.hosts.size).toBe(4);
    expect(fake.writes).toEqual([
      { method: 'DELETE', path: '/api/v1/api/hosts/zorma-scope-check', query: {} },
    ]);
  });

  it('accepts valid credentials without the read scope but says that nothing works', async () => {
    const r = await probeWith({ scopes: { host: ['delete'] } });
    expect(r.ok).toBe(true);
    expect(Object.values(byTool(r)).every((s) => s === 'denied')).toBe(true);
    expect(r.warnings!.map((w) => w.code)).toContain('no_read_scope');
  });

  it('works with PatchMon before 2.0.3', async () => {
    const r = await probeWith({ legacy: true });
    expect(r.ok).toBe(true);
    expect(r.facts).toMatchObject({ hosts_total: 4, hosts_security_required: 2 });
  });

  it('fails as auth on a wrong secret and on an IP refusal', async () => {
    const wrong = await probeWith({}, 'custom_ca', { tokenSecret: 'x'.repeat(64) });
    expect(wrong.ok).toBe(false);
    if (wrong.ok) return;
    expect(wrong.kind).toBe('auth');
    expect(wrong.message).toContain('Invalid API secret');
    expect(wrong.steps!.map((s) => s.status)).toEqual(['failed', 'skipped']);
    await fake.close();

    const ip = await probeWith({ refuseIp: true });
    expect(ip.ok).toBe(false);
    if (ip.ok) return;
    expect(ip.kind).toBe('auth');
    expect(ip.message).toContain('IP allowlist');
  });

  it('reports the certificate of an untrusted server', async () => {
    const r = await probeWith({}, 'system');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.kind).toBe('tls');
    expect(r.observedFingerprintSha256).toBe(fake.fingerprintSha256);
  });

  it('warns about disabled TLS verification', async () => {
    const r = await probeWith({}, 'insecure');
    expect(r.ok).toBe(true);
    expect(r.warnings!.map((w) => w.code)).toContain('tls_insecure');
  });
});
