import { createServer } from 'node:https';
import type { Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ADDRESS_NOT_ALLOWED_CODE,
  AddressNotAllowedError,
  assertPublicLiteral,
  effectiveTargets,
  publicOnlyLookup,
  resolvePublicAddresses,
  withUpstreamTargets,
  type HostResolver,
} from './address-guard.ts';
import { createTestCertificates } from './test-certificates.ts';
import {
  createUpstreamDispatcher,
  inspectPeerCertificate,
  upstreamFetch,
  UpstreamError,
  validateUpstreamTls,
} from './upstream.ts';

const resolver =
  (table: Record<string, string[]>): HostResolver =>
  async (hostname) => {
    const addresses = table[hostname];
    if (!addresses) throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };

const NON_PUBLIC = [
  '127.0.0.1',
  '127.8.8.8',
  '0.0.0.0',
  '10.1.2.3',
  '172.16.0.1',
  '172.31.255.254',
  '192.168.1.1',
  '169.254.169.254',
  '100.64.0.1',
  '224.0.0.1',
  '255.255.255.255',
  '::1',
  '::',
  'fe80::1',
  'fc00::1',
  'fd12:3456:789a::1',
  'ff02::1',
  '::ffff:127.0.0.1',
  '::ffff:10.0.0.1',
  '64:ff9b::7f00:1',
  '2002:7f00:1::1',
];

describe('resolvePublicAddresses', () => {
  it.each(NON_PUBLIC)('refuses the literal %s', async (address) => {
    await expect(resolvePublicAddresses(address)).rejects.toBeInstanceOf(AddressNotAllowedError);
    await expect(resolvePublicAddresses(`[${address}]`)).rejects.toBeInstanceOf(
      AddressNotAllowedError,
    );
    expect(() => assertPublicLiteral(address)).toThrow(AddressNotAllowedError);
  });

  it('accepts public literals without resolving', async () => {
    const never: HostResolver = async () => {
      throw new Error('must not resolve a literal');
    };
    expect(await resolvePublicAddresses('93.184.216.34', { resolve: never })).toEqual([
      { address: '93.184.216.34', family: 4 },
    ]);
    expect(await resolvePublicAddresses('[2606:4700::1111]', { resolve: never })).toEqual([
      { address: '2606:4700::1111', family: 6 },
    ]);
    expect(() => assertPublicLiteral('93.184.216.34')).not.toThrow();
    // A host name is not a literal: the lookup decides.
    expect(() => assertPublicLiteral('localhost')).not.toThrow();
  });

  it('refuses a name when any resolved address is not public', async () => {
    const resolve = resolver({
      'public.test': ['93.184.216.34', '2606:4700::1111'],
      'internal.test': ['10.0.0.5'],
      'mixed.test': ['93.184.216.34', '127.0.0.1'],
      'metadata.test': ['169.254.169.254'],
      'empty.test': [],
    });
    expect(await resolvePublicAddresses('public.test', { resolve })).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:4700::1111', family: 6 },
    ]);
    for (const name of ['internal.test', 'mixed.test', 'metadata.test', 'empty.test']) {
      await expect(resolvePublicAddresses(name, { resolve })).rejects.toBeInstanceOf(
        AddressNotAllowedError,
      );
    }
  });

  it('reports an unresolvable name exactly like a refused one', async () => {
    const resolve = resolver({ 'internal.test': ['10.0.0.5'] });
    const refused = await resolvePublicAddresses('internal.test', { resolve }).catch((e) => e);
    const unknown = await resolvePublicAddresses('nxdomain.test', { resolve }).catch((e) => e);
    expect(unknown).toBeInstanceOf(AddressNotAllowedError);
    expect((unknown as Error).message).toBe((refused as Error).message);
    expect((unknown as AddressNotAllowedError).code).toBe(ADDRESS_NOT_ALLOWED_CODE);
  });
});

describe('publicOnlyLookup', () => {
  const lookup = publicOnlyLookup(
    resolver({ 'public.test': ['93.184.216.34', '2606:4700::1111'], 'rebind.test': ['127.0.0.1'] }),
  );
  const call = (hostname: string, options: { all?: boolean; family?: number }) =>
    new Promise<{ error: unknown; address: unknown; family: unknown }>((resolve) => {
      lookup(hostname, options, (error, address, family) => resolve({ error, address, family }));
    });

  it('hands the checked addresses to the socket (single and all)', async () => {
    expect(await call('public.test', {})).toEqual({
      error: null,
      address: '93.184.216.34',
      family: 4,
    });
    const all = await call('public.test', { all: true });
    expect(all.error).toBeNull();
    expect(all.address).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:4700::1111', family: 6 },
    ]);
  });

  it('fails the lookup for a name that resolves to a private address', async () => {
    for (const options of [{}, { all: true }]) {
      const result = await call('rebind.test', options);
      expect(result.error).toBeInstanceOf(AddressNotAllowedError);
    }
    expect((await call('nxdomain.test', {})).error).toBeInstanceOf(AddressNotAllowedError);
  });
});

describe('ambient target policy', () => {
  it('is any by default, public inside withUpstreamTargets, and never loosened', async () => {
    expect(effectiveTargets()).toBe('any');
    expect(effectiveTargets('public')).toBe('public');
    await withUpstreamTargets('public', async () => {
      expect(effectiveTargets()).toBe('public');
      expect(effectiveTargets('any')).toBe('public');
      await Promise.resolve();
      expect(effectiveTargets()).toBe('public');
      withUpstreamTargets('any', () => expect(effectiveTargets()).toBe('public'));
    });
    withUpstreamTargets('any', () => expect(effectiveTargets()).toBe('any'));
    expect(effectiveTargets()).toBe('any');
  });
});

describe('guarded connections', () => {
  const certs = createTestCertificates();
  let server: Server;
  let port: number;
  let requests = 0;
  let handshakes = 0;

  beforeAll(async () => {
    server = createServer({ cert: certs.leaf.certPem, key: certs.leaf.keyPem }, (_req, res) => {
      requests++;
      res.writeHead(200).end('internal secret');
    });
    server.on('secureConnection', () => handshakes++);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  async function failure(p: Promise<unknown>): Promise<UpstreamError> {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UpstreamError);
    return err as UpstreamError;
  }

  const resolveHost = resolver({
    'rebind.test': ['127.0.0.1'],
    'mixed.test': ['93.184.216.34', '127.0.0.1'],
  });

  it('keeps the policy through validation', () => {
    expect(validateUpstreamTls({ mode: 'insecure', targets: 'public' })).toEqual({
      mode: 'insecure',
      targets: 'public',
    });
    expect(validateUpstreamTls({ mode: 'system', targets: 'any' })).toEqual({ mode: 'system' });
  });

  it('reaches a loopback server without the guard (admin-managed instances are unaffected)', async () => {
    const d = createUpstreamDispatcher({ mode: 'insecure' });
    try {
      const res = await upstreamFetch(d, { url: `https://127.0.0.1:${port}/`, method: 'GET' });
      expect(res.body).toBe('internal secret');
    } finally {
      await d.close();
    }
  });

  it.each([
    ['an IP literal', () => `https://127.0.0.1:${port}/`],
    ['an IPv6 literal', () => `https://[::1]:${port}/`],
    ['localhost', () => `https://localhost:${port}/`],
    ['a name that resolves to loopback', () => `https://rebind.test:${port}/`],
    ['a name with one private address', () => `https://mixed.test:${port}/`],
    ['a name that does not resolve', () => `https://nxdomain.test:${port}/`],
  ])('refuses %s with targets = public, before any connection', async (_label, url) => {
    const before = { requests, handshakes };
    const d = createUpstreamDispatcher(
      { mode: 'insecure', targets: 'public' },
      // `localhost` uses the system resolver (it is in no table), like production would.
      url().includes('localhost') ? {} : { resolveHost },
    );
    try {
      expect(d.tls.targets).toBe('public');
      const err = await failure(upstreamFetch(d, { url: url(), method: 'GET' }));
      expect(err.kind).toBe('network');
      expect(err.code).toBe(ADDRESS_NOT_ALLOWED_CODE);
      expect(err.message).toBe('The upstream address is not allowed or could not be resolved');
    } finally {
      await d.close();
    }
    expect({ requests, handshakes }).toEqual(before);
  });

  it('guards a dispatcher built inside an ambient public context', async () => {
    const d = withUpstreamTargets('public', () => createUpstreamDispatcher({ mode: 'insecure' }));
    try {
      expect(d.tls.targets).toBe('public');
      // Used outside the context: the policy was fixed when the dispatcher was built.
      const err = await failure(
        upstreamFetch(d, { url: `https://127.0.0.1:${port}/`, method: 'GET' }),
      );
      expect(err.code).toBe(ADDRESS_NOT_ALLOWED_CODE);
    } finally {
      await d.close();
    }
  });

  it('guards certificate inspection, explicitly and through the ambient policy', async () => {
    const before = handshakes;
    const explicit = await failure(
      inspectPeerCertificate(`https://127.0.0.1:${port}/`, { targets: 'public' }),
    );
    expect(explicit.code).toBe(ADDRESS_NOT_ALLOWED_CODE);
    const named = await failure(
      inspectPeerCertificate(`https://rebind.test:${port}/`, { targets: 'public', resolveHost }),
    );
    expect(named.code).toBe(ADDRESS_NOT_ALLOWED_CODE);
    const ambient = await failure(
      withUpstreamTargets('public', () => inspectPeerCertificate(`https://127.0.0.1:${port}/`)),
    );
    expect(ambient.code).toBe(ADDRESS_NOT_ALLOWED_CODE);
    expect(handshakes).toBe(before);

    // Unguarded it still works.
    const peer = await inspectPeerCertificate(`https://127.0.0.1:${port}/`);
    expect(peer.certificate.fingerprintSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not read the certificate of a private host after a verification failure', async () => {
    // `system` mode against a self-signed loopback server would normally fail with a TLS error
    // carrying the presented certificate; with the guard there is no connection at all.
    const before = handshakes;
    const d = createUpstreamDispatcher({ mode: 'system', targets: 'public' }, { resolveHost });
    try {
      const err = await failure(
        upstreamFetch(d, { url: `https://rebind.test:${port}/`, method: 'GET' }),
      );
      expect(err.code).toBe(ADDRESS_NOT_ALLOWED_CODE);
      expect(err.certificate).toBeUndefined();
    } finally {
      await d.close();
    }
    expect(handshakes).toBe(before);
  });
});
