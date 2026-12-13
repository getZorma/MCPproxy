import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProbeResult } from '@zorma/connector-sdk';
import { proxmoxConnector } from './index.ts';
import { capabilityMatrix, evaluateNeed, privilegeWarnings } from './permissions.ts';
import {
  FAKE_TOKEN_ID,
  FAKE_TOKEN_SECRET,
  fakeInstance,
  OPERATOR_PERMISSIONS,
  startFakePve,
} from './testing.ts';
import type { FakePve, FakePveOptions } from './testing.ts';

let fake: FakePve;
afterEach(async () => {
  await fake.close();
});

async function probeWith(
  opts: FakePveOptions = {},
  mode: Parameters<typeof fakeInstance>[1] = 'custom_ca',
  secrets?: { tokenId: string; tokenSecret: string },
): Promise<ProbeResult> {
  fake = await startFakePve(opts);
  const inst = fakeInstance(fake, mode);
  const client = await proxmoxConnector.createClient(
    inst.config,
    secrets ?? inst.secrets,
    inst.tls,
  );
  try {
    return await proxmoxConnector.testConnection(client, AbortSignal.timeout(10_000));
  } finally {
    await proxmoxConnector.disposeClient!(client);
  }
}

const operator = {
  tokens: { [FAKE_TOKEN_ID]: { secret: FAKE_TOKEN_SECRET, permissions: OPERATOR_PERMISSIONS } },
};

describe('testConnection', () => {
  it('runs all steps and reports version, node count and capabilities', async () => {
    const r = await probeWith(operator);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.version).toBe('9.1.2');
    expect(r.steps!.map((s) => [s.name, s.status])).toEqual([
      ['version', 'ok'],
      ['permissions', 'ok'],
      ['cluster_status', 'ok'],
      ['nodes', 'ok'],
    ]);
    expect(r.facts).toMatchObject({
      pve_release: '9.1',
      node_count: 2,
      nodes_online: 2,
      cluster_name: 'lab',
      quorate: true,
    });
    expect(r.capabilities).toHaveLength(proxmoxConnector.tools.length);
    expect(r.capabilities!.every((c) => c.status === 'allowed')).toBe(true);
    expect(r.warnings).toEqual([]);
    expect(r.certificate?.fingerprintSha256).toBe(fake.fingerprintSha256);
    expect(r.message).toMatch(/2 node\(s\).*33 of 33 tools/);
  });

  it('marks tools the token cannot run and partial grants', async () => {
    const r = await probeWith({
      tokens: {
        [FAKE_TOKEN_ID]: {
          secret: FAKE_TOKEN_SECRET,
          permissions: { '/vms/100': { 'VM.Audit': 1, 'VM.PowerMgmt': 1 } },
        },
      },
    });
    expect(r.ok).toBe(true);
    const cap = Object.fromEntries(r.capabilities!.map((c) => [c.tool, c]));
    expect(cap.pve_guest_start).toEqual({ tool: 'pve_guest_start', status: 'partial' });
    expect(cap.pve_guest_delete).toMatchObject({
      status: 'denied',
      missing: ['VM.Allocate on /vms'],
    });
    expect(cap.pve_cluster_status).toMatchObject({ status: 'denied', missing: ['Sys.Audit on /'] });
    expect(cap.pve_node_list!.status).toBe('allowed');
    expect(r.steps!.find((s) => s.name === 'cluster_status')!.status).toBe('failed');
    expect(r.warnings!.map((w) => w.code)).toContain('cluster_status_unavailable');
  });

  it('warns about over-privileged tokens', async () => {
    const r = await probeWith(
      { tokens: { 'root@pam!all': { secret: FAKE_TOKEN_SECRET } } },
      'custom_ca',
      { tokenId: 'root@pam!all', tokenSecret: FAKE_TOKEN_SECRET },
    );
    expect(r.ok).toBe(true);
    expect(r.warnings!.map((w) => w.code)).toEqual([
      'root_token',
      'permissions_modify',
      'user_modify',
      'sys_console',
      'guest_agent_unrestricted',
    ]);
  });

  it('flags VM.Monitor as unrestricted guest agent access on PVE 8', async () => {
    const r = await probeWith({
      release: '8.4',
      tokens: {
        [FAKE_TOKEN_ID]: {
          secret: FAKE_TOKEN_SECRET,
          permissions: { ...OPERATOR_PERMISSIONS, '/vms': { 'VM.Audit': 1, 'VM.Monitor': 1 } },
        },
      },
    });
    expect(r.ok && r.warnings!.map((w) => w.code)).toEqual(['vm_monitor']);
    const agent = r.capabilities!.find((c) => c.tool === 'pve_guest_agent_info')!;
    expect(agent.status).toBe('allowed');
  });

  it('fails with kind auth on a wrong secret', async () => {
    const r = await probeWith({}, 'custom_ca', {
      tokenId: FAKE_TOKEN_ID,
      tokenSecret: 'wrong-wrong',
    });
    expect(r).toMatchObject({ ok: false, kind: 'auth' });
    expect(JSON.stringify(r)).not.toContain('wrong-wrong');
    expect(r.steps!.map((s) => s.status)).toEqual(['failed', 'skipped', 'skipped', 'skipped']);
  });

  it('fails with kind tls in system mode and shows issuer and fingerprint', async () => {
    const r = await probeWith({}, 'system');
    expect(r).toMatchObject({ ok: false, kind: 'tls' });
    if (r.ok) return;
    expect(r.observedFingerprintSha256).toBe(fake.fingerprintSha256);
    expect(r.certificate?.issuer).toContain('Zorma Test Root CA');
    expect(r.message).toContain('Zorma Test Root CA');
    expect(r.message).toMatch(/SHA-256 [0-9A-F]{2}(:[0-9A-F]{2}){31}/);
  });

  it('fails with kind tls on a pinned-fingerprint mismatch', async () => {
    fake = await startFakePve();
    const inst = fakeInstance(fake, 'custom_ca');
    const client = await proxmoxConnector.createClient(inst.config, inst.secrets, {
      mode: 'pinned',
      fingerprintSha256: '00'.repeat(32),
    });
    try {
      const r = await proxmoxConnector.testConnection(client, AbortSignal.timeout(10_000));
      expect(r).toMatchObject({
        ok: false,
        kind: 'tls',
        observedFingerprintSha256: fake.fingerprintSha256,
      });
    } finally {
      await client.close();
    }
  });

  it('warns when TLS verification is disabled and offers the fingerprint', async () => {
    const r = await probeWith(operator, 'insecure');
    expect(r.ok).toBe(true);
    const w = r.warnings!.find((x) => x.code === 'tls_insecure')!;
    expect(w.message).toContain('pinned');
    expect(w.message).toContain('Zorma Test Root CA');
  });

  it('fails with kind network when nothing listens', async () => {
    fake = await startFakePve();
    const client = await proxmoxConnector.createClient(
      { baseUrl: 'https://127.0.0.1:9' },
      { tokenId: FAKE_TOKEN_ID, tokenSecret: FAKE_TOKEN_SECRET },
      { mode: 'insecure' },
    );
    try {
      expect(
        await proxmoxConnector.testConnection(client, AbortSignal.timeout(10_000)),
      ).toMatchObject({ ok: false, kind: 'network' });
    } finally {
      await client.close();
    }
  });

  it('reports a standalone node without cluster', async () => {
    const r = await probeWith({ ...operator, clusterName: null, nodes: ['solo'], guests: [] });
    expect(r.ok && r.facts).toMatchObject({ node_count: 1, cluster_name: null, quorate: null });
  });
});

describe('capability evaluation', () => {
  beforeEach(() => undefined);

  it('treats pool grants as partial', () => {
    expect(
      evaluateNeed(
        { '/pool/web': { 'VM.PowerMgmt': 1 } },
        { scope: 'vms', anyOf: ['VM.PowerMgmt'] },
      ),
    ).toBe('partial');
    expect(
      evaluateNeed({ '/vms': { 'VM.PowerMgmt': 1 } }, { scope: 'vms', anyOf: ['VM.PowerMgmt'] }),
    ).toBe('allowed');
    expect(
      evaluateNeed({ '/vms': { 'VM.Audit': 1 } }, { scope: 'vms', anyOf: ['VM.PowerMgmt'] }),
    ).toBe('denied');
    expect(evaluateNeed({}, { scope: 'none', anyOf: [] })).toBe('allowed');
  });

  it('lists the missing privileges', () => {
    expect(capabilityMatrix({}, ['pve_backup_create'], 9)).toEqual([
      {
        tool: 'pve_backup_create',
        status: 'denied',
        missing: ['VM.Audit on /vms', 'VM.Backup on /vms', 'Datastore.AllocateSpace on /storage'],
      },
    ]);
  });

  it('maps pve_backup_delete to Datastore.Allocate or AllocateSpace plus VM.Backup', () => {
    const status = (perms: Record<string, Record<string, number>>) =>
      capabilityMatrix(perms, ['pve_backup_delete'], 9)[0];
    expect(status({ '/storage': { 'Datastore.Allocate': 1 } })).toMatchObject({
      status: 'partial',
    });
    expect(
      status({ '/storage': { 'Datastore.AllocateSpace': 1 }, '/vms': { 'VM.Backup': 1 } }),
    ).toEqual({ tool: 'pve_backup_delete', status: 'allowed' });
    expect(status({ '/vms': { 'VM.Backup': 1 } })).toMatchObject({ status: 'denied' });
  });

  it('reports a clone as denied without storage and bridge privileges, partial with some', () => {
    const vms = { '/vms': { 'VM.Audit': 1, 'VM.Clone': 1, 'VM.Allocate': 1 } };
    expect(capabilityMatrix(vms, ['pve_guest_clone'], 9)).toEqual([
      {
        tool: 'pve_guest_clone',
        status: 'denied',
        missing: ['Datastore.AllocateSpace on /storage', 'SDN.Use on /sdn'],
      },
    ]);
    expect(
      capabilityMatrix(
        {
          ...vms,
          '/storage': { 'Datastore.AllocateSpace': 1 },
          '/sdn/zones/localnetwork/vmbr0': { 'SDN.Use': 0 },
        },
        ['pve_guest_clone'],
        9,
      ),
    ).toEqual([{ tool: 'pve_guest_clone', status: 'partial' }]);
    const full = {
      ...vms,
      '/storage': { 'Datastore.AllocateSpace': 1 },
      '/sdn/zones': { 'SDN.Use': 1 },
    };
    expect(capabilityMatrix(full, ['pve_guest_clone'], 8)).toEqual([
      { tool: 'pve_guest_clone', status: 'allowed' },
    ]);
    // Before PVE 8 bridges were not checked.
    expect(
      capabilityMatrix(
        { ...vms, '/storage': { 'Datastore.AllocateSpace': 1 } },
        ['pve_guest_clone'],
        7,
      ),
    ).toEqual([{ tool: 'pve_guest_clone', status: 'allowed' }]);
  });

  it('reports a config update as partial when only some settings can be changed', () => {
    expect(
      capabilityMatrix(
        { '/vms': { 'VM.Audit': 1, 'VM.Config.Options': 1 } },
        ['pve_guest_config_update'],
        9,
      ),
    ).toEqual([
      {
        tool: 'pve_guest_config_update',
        status: 'partial',
        missing: [
          'VM.Config.CPU on /vms (for cores, cpulimit, sockets, cpu, numa)',
          'VM.Config.Memory on /vms (for memory, balloon, swap)',
          'VM.Config.HWType on /vms (for machine, tablet, hotplug)',
          'VM.Config.Network on /vms (for container name)',
          'VM.Allocate on /vms (for features.nesting)',
        ],
      },
    ]);
    expect(
      capabilityMatrix({ '/vms': { 'VM.Audit': 1 } }, ['pve_guest_config_update'], 9)[0],
    ).toMatchObject({ status: 'denied' });
  });

  it('reports a config update with only one VM.Config.* privilege as partial, not denied', () => {
    const [cap] = capabilityMatrix(
      { '/vms': { 'VM.Audit': 1, 'VM.Config.HWType': 1 } },
      ['pve_guest_config_update'],
      9,
    );
    expect(cap).toEqual({
      tool: 'pve_guest_config_update',
      status: 'partial',
      missing: [
        'VM.Config.CPU on /vms (for cores, cpulimit, sockets, cpu, numa)',
        'VM.Config.Memory on /vms (for memory, balloon, swap)',
        'VM.Config.Options on /vms (for VM name, description, tags, onboot, startup, protection, agent, bios, ostype)',
        'VM.Config.Network on /vms (for container name)',
        'VM.Allocate on /vms (for features.nesting)',
      ],
    });
  });

  it('reports a config update without VM.Allocate as partial with only the features line missing', () => {
    expect(
      capabilityMatrix(
        {
          '/vms': {
            'VM.Audit': 1,
            'VM.Config.CPU': 1,
            'VM.Config.Memory': 1,
            'VM.Config.HWType': 1,
            'VM.Config.Network': 1,
            'VM.Config.Options': 1,
          },
        },
        ['pve_guest_config_update'],
        9,
      ),
    ).toEqual([
      {
        tool: 'pve_guest_config_update',
        status: 'partial',
        missing: ['VM.Allocate on /vms (for features.nesting)'],
      },
    ]);
    // With VM.Allocate as well nothing is missing.
    expect(
      capabilityMatrix(
        {
          '/vms': {
            'VM.Audit': 1,
            'VM.Allocate': 1,
            'VM.Config.CPU': 1,
            'VM.Config.Memory': 1,
            'VM.Config.HWType': 1,
            'VM.Config.Network': 1,
            'VM.Config.Options': 1,
          },
        },
        ['pve_guest_config_update'],
        9,
      ),
    ).toEqual([{ tool: 'pve_guest_config_update', status: 'allowed' }]);
  });

  it('allows config update and create for the operator role', () => {
    for (const major of [8, 9]) {
      expect(
        capabilityMatrix(
          OPERATOR_PERMISSIONS,
          ['pve_guest_config_update', 'pve_guest_create'],
          major,
        ),
      ).toEqual([
        { tool: 'pve_guest_config_update', status: 'allowed' },
        { tool: 'pve_guest_create', status: 'allowed' },
      ]);
    }
  });

  it('reports a guest creation without VM.Config.Options as denied', () => {
    const { 'VM.Config.Options': _drop, ...rest } = OPERATOR_PERMISSIONS['/vms']!;
    const [cap] = capabilityMatrix(
      { ...OPERATOR_PERMISSIONS, '/vms': rest },
      ['pve_guest_create'],
      9,
    );
    expect(cap).toEqual({
      tool: 'pve_guest_create',
      status: 'denied',
      missing: ['VM.Config.Options on /vms'],
    });
  });

  it('produces no warnings for a least-privilege token', () => {
    expect(privilegeWarnings(OPERATOR_PERMISSIONS, FAKE_TOKEN_ID, 9)).toEqual([]);
  });
});
