import { createTestToolContext } from '@zorma/connector-sdk/testing';
import type { ToolContext, ToolResult } from '@zorma/connector-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProxmoxClient } from './client.ts';
import { proxmoxConnector } from './index.ts';
import { RESULT_BUDGET } from './shape.ts';
import { createFakeClient, FAKE_TOKEN_ID, startFakePve } from './testing.ts';
import type { FakePve } from './testing.ts';

let fake: FakePve;
let client: ProxmoxClient;

beforeEach(async () => {
  fake = await startFakePve();
  client = createFakeClient(fake);
});
afterEach(async () => {
  await client.close();
  await fake.close();
});

type Data = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

interface Call {
  result: ToolResult;
  data: Data;
  isError: boolean;
}

const createTool = proxmoxConnector.tools.find((t) => t.name === 'pve_guest_create')!;

async function call(
  args: Record<string, unknown> = {},
  overrides: Partial<Omit<ToolContext<ProxmoxClient>, 'client'>> = {},
): Promise<Call> {
  const parsed = createTool.input.parse(args); // as the gateway does before calling the handler
  const ctx = createTestToolContext(client, overrides);
  const result = await createTool.handler(parsed, ctx);
  const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
  expect(text.length, 'result size').toBeLessThanOrEqual(RESULT_BUDGET + 2_000);
  return { result, data: JSON.parse(text) as Data, isError: result.isError === true };
}

async function ok(args: Record<string, unknown> = {}): Promise<Data> {
  const r = await call(args);
  expect(r.isError, JSON.stringify(r.data)).toBe(false);
  return r.data;
}

async function fails(args: Record<string, unknown> = {}): Promise<Data> {
  const r = await call(args);
  expect(r.isError, JSON.stringify(r.data)).toBe(true);
  expect(r.result.structuredContent).toEqual(r.data);
  expect(Object.keys(r.data).sort()).toEqual(
    expect.arrayContaining(['code', 'message', 'retryable']),
  );
  return r.data;
}

const TEMPLATE = 'local:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst';
const ct = { type: 'lxc', node: 'pve1', name: 'ct1', storage: 'local-lvm', template: TEMPLATE };
const vm = { type: 'qemu', node: 'pve1', name: 'vm1', storage: 'local-lvm' };

const posts = () => fake.requests.filter((r) => r.method === 'POST');
const lxcPost = () =>
  fake.requests.find((r) => r.method === 'POST' && r.path === '/nodes/pve1/lxc');
const qemuPost = () =>
  fake.requests.find((r) => r.method === 'POST' && r.path === '/nodes/pve1/qemu');

const VM_PRIVS = {
  'VM.Allocate': 1,
  'VM.Config.Disk': 1,
  'VM.Config.CPU': 1,
  'VM.Config.Memory': 1,
  'VM.Config.Network': 1,
  'VM.Config.Options': 1,
  'VM.Config.HWType': 1,
};
const REST_PRIVS = {
  '/storage': { 'Datastore.AllocateSpace': 1 },
  '/sdn/zones/localnetwork/vmbr0': { 'SDN.Use': 0 },
};

describe('pve_guest_create options', () => {
  it('creates a container with features, onboot, startup and protection', async () => {
    const d = await ok({
      ...ct,
      features: { nesting: true },
      onboot: true,
      startup: 'order=2,up=30',
      protection: true,
    });
    expect(d).toMatchObject({
      ok: true,
      vmid: 103,
      type: 'lxc',
      unprivileged: true,
      features: 'nesting=1',
      onboot: true,
      startup: 'order=2,up=30',
      protection: true,
    });
    expect(d.security_notes).toHaveLength(1);
    expect(d.security_notes[0]).toMatch(/^nesting:/);
    expect(fake.guest(103)!.config).toMatchObject({
      features: 'nesting=1',
      onboot: 1,
      startup: 'order=2,up=30',
      protection: 1,
      unprivileged: 1,
    });
    expect(lxcPost()?.params).toMatchObject({
      features: 'nesting=1',
      onboot: '1',
      startup: 'order=2,up=30',
      protection: '1',
      unprivileged: '1',
    });
  });

  describe('nesting shorthand', () => {
    it('nesting alone sends exactly features nesting=1 and reports a security note', async () => {
      const d = await ok({ ...ct, nesting: true });
      expect(lxcPost()?.params.features).toBe('nesting=1');
      expect(d.features).toBe('nesting=1');
      expect(d.security_notes).toEqual([expect.stringMatching(/^nesting:/)]);
      expect(fake.guest(103)!.config.features).toBe('nesting=1');
    });

    it('accepts nesting together with an agreeing features.nesting', async () => {
      const d = await ok({ ...ct, nesting: true, features: { nesting: true } });
      expect(lxcPost()?.params.features).toBe('nesting=1');
      expect(d.security_notes).toHaveLength(1);
    });

    it('accepts agreeing false values and sends no features', async () => {
      await ok({ ...ct, nesting: false, features: { nesting: false } });
      expect(lxcPost()?.params).not.toHaveProperty('features');
    });

    it.each([
      ['nesting false vs features.nesting true', { nesting: false, features: { nesting: true } }],
      ['nesting true vs features.nesting false', { nesting: true, features: { nesting: false } }],
    ])('refuses a contradiction (%s) before any cluster call', async (_label, extra) => {
      const d = await fails({ ...ct, ...extra });
      expect(d).toMatchObject({
        code: 'invalid_argument',
        message: 'nesting contradicts features.nesting; give only features.nesting.',
        details: { fields: { nesting: 'contradicts features.nesting' } },
      });
      expect(fake.requests).toEqual([]);
      expect(fake.guests.has(103)).toBe(false);
    });

    it('nesting:false alone sends no features param', async () => {
      const d = await ok({ ...ct, nesting: false });
      expect(lxcPost()?.params).not.toHaveProperty('features');
      expect(d).not.toHaveProperty('features');
      expect(d).not.toHaveProperty('security_notes');
      expect(fake.guest(103)!.config).not.toHaveProperty('features');
    });

    it('sends no features and no security notes when nothing is given or all flags are false', async () => {
      const plain = await ok(ct);
      expect(lxcPost()?.params).not.toHaveProperty('features');
      expect(plain).not.toHaveProperty('features');
      expect(plain).not.toHaveProperty('security_notes');
      const off = await ok({
        ...ct,
        name: 'ct2',
        features: { nesting: false },
      });
      expect(off).not.toHaveProperty('features');
      expect(off).not.toHaveProperty('security_notes');
      const second = posts().filter((r) => r.path === '/nodes/pve1/lxc')[1];
      expect(second?.params).not.toHaveProperty('features');
    });
  });

  it('dry_run shows the plan with features and security notes and creates nothing', async () => {
    const guestsBefore = fake.guests.size;
    const d = await ok({
      ...ct,
      features: { nesting: true },
      onboot: true,
      startup: 'order=1,down=60',
      protection: true,
      dry_run: true,
    });
    expect(d).toMatchObject({
      dry_run: true,
      vmid: 103,
      type: 'lxc',
      unprivileged: true,
      features: 'nesting=1',
      onboot: true,
      startup: 'order=1,down=60',
      protection: true,
      start: false,
    });
    expect(d.security_notes).toEqual([expect.stringMatching(/^nesting:/)]);
    expect(posts()).toEqual([]);
    expect(fake.guests.size).toBe(guestsBefore);
    expect(fake.guests.has(103)).toBe(false);

    // The plain nesting shorthand shows the same plan.
    const sugar = await ok({ ...ct, nesting: true, dry_run: true });
    expect(sugar).toMatchObject({ features: 'nesting=1' });
    expect(sugar.security_notes).toHaveLength(1);
    expect(posts()).toEqual([]);
  });

  describe('virtual machines', () => {
    it('stores onboot, startup and protection', async () => {
      const d = await ok({
        ...vm,
        onboot: true,
        startup: 'order=5,up=10,down=20',
        protection: true,
      });
      expect(d).toMatchObject({
        ok: true,
        type: 'qemu',
        onboot: true,
        startup: 'order=5,up=10,down=20',
        protection: true,
      });
      expect(d).not.toHaveProperty('features');
      expect(d).not.toHaveProperty('security_notes');
      expect(fake.guest(103)!.config).toMatchObject({
        onboot: 1,
        startup: 'order=5,up=10,down=20',
        protection: 1,
      });
      expect(qemuPost()?.params).toMatchObject({
        onboot: '1',
        startup: 'order=5,up=10,down=20',
        protection: '1',
      });
    });

    it('sends no protection when it is false and no onboot/startup when not given', async () => {
      await ok({ ...vm, protection: false });
      expect(qemuPost()?.params).not.toHaveProperty('protection');
      expect(qemuPost()?.params).not.toHaveProperty('onboot');
      expect(qemuPost()?.params).not.toHaveProperty('startup');
      expect(fake.guest(103)!.config).not.toHaveProperty('protection');
    });

    it('refuses features and the nesting shorthand', async () => {
      expect(await fails({ ...vm, features: { nesting: true } })).toMatchObject({
        code: 'invalid_argument',
        message: 'features: only supported for containers (type lxc).',
        details: { fields: { features: expect.stringContaining('containers') } },
      });
      const nesting = await fails({ ...vm, nesting: true });
      expect(nesting).toMatchObject({
        code: 'invalid_argument',
        details: { fields: { nesting: expect.stringContaining('containers') } },
      });
      expect(nesting.message).toContain('nesting');
      const both = await fails({ ...vm, nesting: true, features: { nesting: true } });
      expect(both.details.fields).toHaveProperty('features');
      expect(both.details.fields).toHaveProperty('nesting');
      expect(fake.requests).toEqual([]);
      expect(posts()).toEqual([]);
    });

    it('refuses an empty features object too (the key is given)', async () => {
      expect(await fails({ ...vm, features: {} })).toMatchObject({
        code: 'invalid_argument',
        details: { fields: { features: expect.any(String) } },
      });
    });
  });

  describe('input schema', () => {
    const base = { ...ct };
    const parse = (extra: Record<string, unknown>) =>
      createTool.input.safeParse({ ...base, ...extra });

    it.each([
      '',
      '1',
      'order=1,order=2',
      'order=1,foo=2',
      'order=1 ',
      ' order=1',
      'order=',
      'order=1,',
    ])('rejects startup %j', (startup) => {
      expect(parse({ startup }).success).toBe(false);
    });

    it.each(['order=1', 'order=1,up=30,down=60', 'down=5,order=2', 'up=0'])(
      'accepts startup %j',
      (startup) => {
        expect(parse({ startup }).success).toBe(true);
      },
    );

    it.each<[string, unknown]>([
      ['a raw features string', 'nesting=1'],
      ['force_rw_sys', { force_rw_sys: true }],
      ['keyctl', { keyctl: true }],
      ['fuse', { fuse: true }],
      ['mknod', { mknod: true }],
      ['mount', { mount: ['nfs'] }],
      ['keyctl set to false', { nesting: true, keyctl: false }],
      ['a number as flag', { nesting: 1 }],
      ['an unknown key', { foo: true }],
    ])('rejects features with %s', (_label, features) => {
      expect(parse({ features }).success).toBe(false);
    });

    it('accepts well-formed features', () => {
      expect(parse({ features: { nesting: true } }).success).toBe(true);
      expect(parse({ features: { nesting: false } }).success).toBe(true);
      expect(parse({ features: {} }).success).toBe(true);
    });

    it('drops unprivileged and raw options, and the request still sends unprivileged 1', async () => {
      const parsed = createTool.input.parse({ ...base, unprivileged: false, mp0: '/etc,mp=/host' });
      expect(parsed).not.toHaveProperty('unprivileged');
      expect(parsed).not.toHaveProperty('mp0');
      const d = await ok({ ...base, unprivileged: false });
      expect(d.unprivileged).toBe(true);
      expect(lxcPost()?.params.unprivileged).toBe('1');
      expect(fake.guest(103)!.config.unprivileged).toBe(1);
    });
  });

  describe('privileges', () => {
    it('refuses a token without VM.Config.Options (startup, onboot, protection)', async () => {
      const { 'VM.Config.Options': _drop, ...withoutOptions } = VM_PRIVS;
      fake.tokens[FAKE_TOKEN_ID]!.permissions = { '/vms': withoutOptions, ...REST_PRIVS };
      const d = await fails({ ...vm, startup: 'order=1' });
      expect(d.code).toBe('permission_denied');
      expect(fake.guests.has(103)).toBe(false);
      expect(await fails({ ...vm, onboot: true })).toMatchObject({ code: 'permission_denied' });
      expect(await fails({ ...vm, protection: true })).toMatchObject({
        code: 'permission_denied',
      });
      expect(await fails({ ...ct, startup: 'order=1' })).toMatchObject({
        code: 'permission_denied',
      });

      fake.tokens[FAKE_TOKEN_ID]!.permissions = { '/vms': VM_PRIVS, ...REST_PRIVS };
      expect(await ok({ ...vm, startup: 'order=1', onboot: true, protection: true })).toMatchObject(
        {
          ok: true,
          vmid: 103,
        },
      );
    });

    it('lets a token with the create privileges set nesting', async () => {
      fake.tokens[FAKE_TOKEN_ID]!.permissions = { '/vms': VM_PRIVS, ...REST_PRIVS };
      expect(await ok({ ...ct, features: { nesting: true } })).toMatchObject({
        ok: true,
        features: 'nesting=1',
      });
    });
  });
});
