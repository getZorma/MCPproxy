import { createTestCertificates } from '@zorma/connector-sdk/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { normalizeBaseUrl, ProxmoxClient } from './client.ts';
import { PveError } from './errors.ts';
import { buildPath, parseUpid } from './ids.ts';
import { createFakeClient, FAKE_TOKEN_ID, FAKE_TOKEN_SECRET, startFakePve } from './testing.ts';
import type { FakePve } from './testing.ts';

let fake: FakePve;
const clients: ProxmoxClient[] = [];
const track = (c: ProxmoxClient) => (clients.push(c), c);

beforeAll(async () => {
  fake = await startFakePve();
});
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
  await fake.close();
});
afterEach(() => fake.clearInjections());

async function pveError(p: Promise<unknown>): Promise<PveError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(PveError);
  return err as PveError;
}

describe('base URL normalisation', () => {
  it.each([
    ['https://pve.example.com', 'https://pve.example.com:8006/api2/json'],
    ['https://pve.example.com/', 'https://pve.example.com:8006/api2/json'],
    ['https://pve.example.com:8006', 'https://pve.example.com:8006/api2/json'],
    ['https://pve.example.com:443', 'https://pve.example.com:443/api2/json'],
    ['https://pve.example.com:8006/api2/json/', 'https://pve.example.com:8006/api2/json'],
    ['https://proxy.example.com:443/pve', 'https://proxy.example.com:443/pve/api2/json'],
    ['https://192.0.2.10', 'https://192.0.2.10:8006/api2/json'],
    ['https://[2001:db8::1]', 'https://[2001:db8::1]:8006/api2/json'],
    ['  HTTPS://PVE.example.com:8006  ', 'https://pve.example.com:8006/api2/json'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeBaseUrl(input)).toBe(expected);
  });

  it.each([
    'http://pve.example.com:8006',
    'ftp://pve.example.com',
    'https://user:pass@pve.example.com',
    'https://pve.example.com?x=1',
    'https://pve.example.com#frag',
    'pve.example.com',
  ])('refuses %s', (input) => {
    expect(() => normalizeBaseUrl(input)).toThrow();
  });
});

describe('client construction', () => {
  it('validates the token id', () => {
    for (const tokenId of ['root@pam', 'mcp', 'a@b!c d', '@pve!x', 'a@1realm!x']) {
      expect(
        () =>
          new ProxmoxClient({
            baseUrl: fake.url,
            tokenId,
            tokenSecret: 's',
            tls: { mode: 'insecure' },
          }),
        tokenId,
      ).toThrow(/user@realm!tokenname/);
    }
  });

  it('rejects secrets that could break the header', () => {
    expect(
      () =>
        new ProxmoxClient({
          baseUrl: fake.url,
          tokenId: 'a@pve!bb',
          tokenSecret: 'x\r\nX-Evil: 1',
          tls: { mode: 'insecure' },
        }),
    ).toThrow(/invalid characters/);
  });
});

describe('path parameters', () => {
  it('fills validated placeholders', () => {
    expect(
      buildPath('/nodes/{node}/{type}/{vmid}', { node: 'pve1', type: 'qemu', vmid: 100 }),
    ).toBe('/nodes/pve1/qemu/100');
    const upid = 'UPID:pve1:00001234:00005678:6759A000:qmstart:100:automation@pve!mcp:';
    expect(buildPath('/nodes/{node}/tasks/{upid}/status', { node: 'pve1', upid })).toBe(
      `/nodes/pve1/tasks/${encodeURIComponent(upid)}/status`,
    );
  });

  it.each([
    [{ node: '../access', vmid: 100, type: 'qemu' }],
    [{ node: 'pve1/../../access', vmid: 100, type: 'qemu' }],
    [{ node: 'pve1%2f', vmid: 100, type: 'qemu' }],
    [{ node: 'pve1', vmid: '100/../../', type: 'qemu' }],
    [{ node: 'pve1', vmid: 99, type: 'qemu' }],
    [{ node: 'pve1', vmid: 100.5, type: 'qemu' }],
    [{ node: 'pve1', vmid: 100, type: 'openvz' }],
    [{ node: 'pve1', vmid: 100 }],
  ])('refuses %j', (values) => {
    expect(() => buildPath('/nodes/{node}/{type}/{vmid}', values)).toThrow(
      /Invalid path parameter/,
    );
  });

  it('refuses injection through every path parameter at call time', async () => {
    const client = track(createFakeClient(fake));
    const before = fake.requests.length;
    await expect(
      client.call('nodeStatus', { path: { node: 'pve1/../../access' } }),
    ).rejects.toThrow();
    await expect(
      client.call('snapshotDelete', {
        type: 'qemu',
        path: { node: 'pve1', vmid: 100, snapname: 'x/../../..' },
      }),
    ).rejects.toThrow();
    await expect(
      client.call('storageContent', { path: { node: 'pve1', storage: 'local/../../' } }),
    ).rejects.toThrow();
    await expect(
      client.call('taskStatus', { path: { node: 'pve1', upid: 'UPID:../x' } }),
    ).rejects.toThrow();
    expect(fake.requests.length).toBe(before);
  });

  it('refuses parameters that are not declared for the endpoint', async () => {
    const client = track(createFakeClient(fake));
    await expect(
      client.call('guestStart', {
        type: 'qemu',
        path: { node: 'pve1', vmid: 100 },
        params: { skiplock: true },
      }),
    ).rejects.toThrow();
    await expect(
      client.call('guestConfigUpdate', {
        type: 'lxc',
        path: { node: 'pve2', vmid: 200 },
        params: { balloon: 1 },
      }),
    ).rejects.toThrow();
  });

  it('refuses guest endpoints for the wrong guest type', async () => {
    const client = track(createFakeClient(fake));
    const err = await pveError(
      client.call('agentOsInfo', { type: 'lxc', path: { node: 'pve2', vmid: 200 } }),
    );
    expect(err.code).toBe('invalid_argument');
  });
});

describe('UPID parsing', () => {
  it('parses node, type, id and user', () => {
    expect(
      parseUpid('UPID:pve-2:0000ABCD:00012345:6759A000:vzdump:100:automation@pve!mcp:'),
    ).toMatchObject({
      node: 'pve-2',
      pid: 0xabcd,
      starttime: 0x6759a000,
      type: 'vzdump',
      id: '100',
      user: 'automation@pve!mcp',
    });
    expect(parseUpid('UPID:pve1:1:2:3:x:y:z:')).toBeUndefined();
    expect(parseUpid('UPID:../x:00000001:00000002:00000003:t::u:')).toBeUndefined();
  });
});

describe('requests', () => {
  it('authenticates with the PVEAPIToken header against /api2/json', async () => {
    const client = track(createFakeClient(fake));
    const v = await client.call<{ release: string }>('version');
    expect(v.release).toBe('9.1');
    expect(fake.requests.at(-1)).toMatchObject({ method: 'GET', path: '/version' });
  });

  it('sends POST parameters as a form body and booleans as 0/1', async () => {
    const client = track(createFakeClient(fake));
    await client.call('vzdump', {
      path: { node: 'pve1' },
      params: { vmid: 100, storage: 'backup-nfs', protected: true },
    });
    expect(fake.requests.at(-1)).toMatchObject({
      method: 'POST',
      path: '/nodes/pve1/vzdump',
      params: { vmid: '100', storage: 'backup-nfs', protected: '1' },
    });
  });

  it('returns attributes beside data (task log total)', async () => {
    const client = track(createFakeClient(fake));
    const upid = await client.call<string>('guestReboot', {
      type: 'lxc',
      path: { node: 'pve2', vmid: 200 },
    });
    const env = await client.callEnvelope<unknown[]>('taskLog', {
      path: { node: 'pve2', upid },
      params: { start: 0, limit: 1 },
    });
    expect(env.total).toBeGreaterThanOrEqual(1);
  });
});

describe('TLS modes against the fake server', () => {
  const make = (tls: ConstructorParameters<typeof ProxmoxClient>[0]['tls']) =>
    track(
      new ProxmoxClient({
        baseUrl: fake.url,
        tokenId: FAKE_TOKEN_ID,
        tokenSecret: FAKE_TOKEN_SECRET,
        tls,
      }),
    );

  it('system: fails against the self-signed chain with issuer and fingerprint', async () => {
    const err = await pveError(make({ mode: 'system' }).call('version'));
    expect(err.code).toBe('tls_error');
    expect(err.details).toMatchObject({
      fingerprint_sha256: fake.fingerprintSha256,
      issuer: expect.stringContaining('Zorma Test Root CA'),
    });
  });

  it('custom_ca: succeeds with the CA and exposes the leaf fingerprint', async () => {
    const client = make(fake.tls('custom_ca'));
    await client.call('version');
    expect(client.observedCertificate()?.fingerprintSha256).toBe(fake.fingerprintSha256);
  });

  it('custom_ca: fails with an unrelated CA', async () => {
    const err = await pveError(
      make({ mode: 'custom_ca', caPem: createTestCertificates().ca.certPem }).call('version'),
    );
    expect(err.code).toBe('tls_error');
  });

  it('pinned: succeeds with the leaf fingerprint and fails on mismatch', async () => {
    await expect(make(fake.tls('pinned')).call('version')).resolves.toBeTruthy();
    const err = await pveError(
      make({ mode: 'pinned', fingerprintSha256: 'ab'.repeat(32) }).call('version'),
    );
    expect(err.code).toBe('tls_error');
    expect(err.message).toMatch(/pinned fingerprint/);
    expect(err.certificate?.fingerprintSha256).toBe(fake.fingerprintSha256);
  });

  it('insecure: succeeds without verification', async () => {
    await expect(make({ mode: 'insecure' }).call('version')).resolves.toBeTruthy();
  });
});

describe('error mapping', () => {
  const at = { type: 'qemu' as const, path: { node: 'pve1', vmid: 100 } };

  it('401 → unauthenticated with a generic message', async () => {
    const client = track(
      new ProxmoxClient({
        baseUrl: fake.url,
        tokenId: FAKE_TOKEN_ID,
        tokenSecret: 'wrong-secret-123',
        tls: fake.tls(),
      }),
    );
    const err = await pveError(client.call('version'));
    expect(err).toMatchObject({ code: 'unauthenticated', retryable: false, status: 401 });
    expect(err.message).not.toContain('wrong-secret-123');
    expect(JSON.stringify(err.toPayload())).not.toContain('wrong-secret-123');
  });

  it('403 → permission_denied naming path and privilege', async () => {
    fake.injectError({
      path: '/nodes/pve1/qemu/100/status/current',
      status: 403,
      message: 'Permission check failed (/vms/100, VM.Audit)',
    });
    const err = await pveError(track(createFakeClient(fake)).call('guestStatus', at));
    expect(err.code).toBe('permission_denied');
    expect(err.details).toEqual({ path: '/vms/100', privilege: 'VM.Audit' });
    expect(err.message).toContain('VM.Audit');
  });

  it('400 → invalid_argument with per-field details', async () => {
    const err = await pveError(
      track(createFakeClient(fake)).call('clusterNextId', { params: { vmid: 100 } }),
    );
    expect(err.code).toBe('invalid_argument');
    expect(err.details).toEqual({ fields: { vmid: 'VM 100 already exists' } });
  });

  it('500 locked → conflict (retryable)', async () => {
    fake.injectError({
      method: 'POST',
      path: /status\/start$/,
      status: 500,
      message: 'VM 100 is locked (backup)',
    });
    const err = await pveError(track(createFakeClient(fake)).call('guestStart', at));
    expect(err).toMatchObject({ code: 'conflict', retryable: true });
    expect(err.message).toBe('VM 100 is locked (backup)');
  });

  it('"does not exist" → not_found', async () => {
    const err = await pveError(
      track(createFakeClient(fake)).call('guestStatus', {
        type: 'qemu',
        path: { node: 'pve1', vmid: 4242 },
      }),
    );
    expect(err.code).toBe('not_found');
  });

  it('596 → unavailable (retryable)', async () => {
    fake.injectError({ status: 596, message: 'Connection timed out' });
    const err = await pveError(track(createFakeClient(fake)).call('nodes'));
    expect(err).toMatchObject({ code: 'unavailable', retryable: true });
  });

  it('501 → unsupported', async () => {
    fake.injectError({ status: 501, message: "Method 'GET /x' not implemented" });
    expect((await pveError(track(createFakeClient(fake)).call('nodes'))).code).toBe('unsupported');
  });

  it('other 500 → upstream_error', async () => {
    fake.injectError({ status: 500, message: 'something odd' });
    expect((await pveError(track(createFakeClient(fake)).call('nodes'))).code).toBe(
      'upstream_error',
    );
  });

  it('connection refused → unavailable', async () => {
    const client = track(
      new ProxmoxClient({
        baseUrl: 'https://127.0.0.1:9',
        tokenId: FAKE_TOKEN_ID,
        tokenSecret: FAKE_TOKEN_SECRET,
        tls: { mode: 'insecure' },
      }),
    );
    expect(await pveError(client.call('version'))).toMatchObject({
      code: 'unavailable',
      retryable: true,
    });
  });

  it('slow answer → timeout; abort → cancelled', async () => {
    const client = track(createFakeClient(fake, { timeoutMs: 100 }));
    fake.injectError({ status: 500, message: 'late', delayMs: 1_000 });
    expect((await pveError(client.call('nodes'))).code).toBe('timeout');
    fake.injectError({ status: 500, message: 'late', delayMs: 1_000 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    expect(
      (await pveError(track(createFakeClient(fake)).call('nodes', { signal: ac.signal }))).code,
    ).toBe('cancelled');
  });

  it('caps the response size', async () => {
    const client = track(createFakeClient(fake, { maxResponseBytes: 200 }));
    expect((await pveError(client.call('clusterResources'))).code).toBe('response_too_large');
  });

  it('never includes the secret in errors', async () => {
    fake.injectError({ status: 500, message: `echo ${FAKE_TOKEN_SECRET}` });
    const err = await pveError(track(createFakeClient(fake)).call('nodes'));
    expect(err.message).not.toContain(FAKE_TOKEN_SECRET);
    expect(err.message).toContain('***');
  });
});
