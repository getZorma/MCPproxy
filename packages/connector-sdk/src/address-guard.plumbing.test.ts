import { createServer } from 'node:https';
import type { Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import type * as Shared from '@zorma/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ADDRESS_NOT_ALLOWED_CODE, type HostResolver } from './address-guard.ts';
import { createTestCertificates } from './test-certificates.ts';
import {
  createUpstreamDispatcher,
  inspectPeerCertificate,
  upstreamFetch,
  UpstreamError,
} from './upstream.ts';

// The guard only ever lets public addresses through, and no test may depend on the internet. To
// exercise the allowed path with real sockets, this file (and only this file) declares one
// loopback address "public". Everything else about the guard is the production code. (`vi.mock`
// is hoisted above the imports.)
const ALLOWED = '127.0.0.1';
vi.mock('@zorma/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof Shared>();
  return {
    ...actual,
    isPublicIp: (ip: string | null | undefined) => ip === '127.0.0.1' || actual.isPublicIp(ip),
  };
});

describe('guarded connections: the allowed path, with real sockets', () => {
  const certs = createTestCertificates();
  let server: Server;
  let port: number;
  const seenHosts: string[] = [];
  const lookups: string[] = [];

  let answers: Record<string, string[]> = {};
  const resolveHost: HostResolver = async (hostname) => {
    lookups.push(hostname);
    const addresses = answers[hostname];
    if (!addresses) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };

  beforeAll(async () => {
    server = createServer({ cert: certs.leaf.certPem, key: certs.leaf.keyPem }, (req, res) => {
      seenHosts.push(req.headers.host ?? '');
      res.writeHead(200).end('reached');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('connects a host name to the address that was checked, and keeps the name for TLS and Host', async () => {
    answers = { 'pve.allowed.test': [ALLOWED] };
    const d = createUpstreamDispatcher({ mode: 'insecure', targets: 'public' }, { resolveHost });
    try {
      const res = await upstreamFetch(d, {
        url: `https://pve.allowed.test:${port}/`,
        method: 'GET',
      });
      expect(res.body).toBe('reached');
      expect(seenHosts.at(-1)).toBe(`pve.allowed.test:${port}`);
      expect(lookups).toContain('pve.allowed.test');
    } finally {
      await d.close();
    }
  });

  it('connects an allowed IP literal without any lookup', async () => {
    const before = lookups.length;
    const d = createUpstreamDispatcher({ mode: 'insecure', targets: 'public' }, { resolveHost });
    try {
      const res = await upstreamFetch(d, { url: `https://${ALLOWED}:${port}/`, method: 'GET' });
      expect(res.body).toBe('reached');
      expect(lookups.length).toBe(before);
    } finally {
      await d.close();
    }
  });

  it('checks every new connection again: a name that later resolves elsewhere is refused', async () => {
    answers = { 'rebind.test': [ALLOWED] };
    const first = createUpstreamDispatcher(
      { mode: 'insecure', targets: 'public' },
      { resolveHost },
    );
    try {
      const res = await upstreamFetch(first, {
        url: `https://rebind.test:${port}/`,
        method: 'GET',
      });
      expect(res.body).toBe('reached');
    } finally {
      await first.close();
    }

    // The attacker's DNS now answers with an internal address (still this very server).
    answers = { 'rebind.test': ['127.0.0.2'] };
    const requestsBefore = seenHosts.length;
    const second = createUpstreamDispatcher(
      { mode: 'insecure', targets: 'public' },
      { resolveHost },
    );
    try {
      const err = await upstreamFetch(second, {
        url: `https://rebind.test:${port}/`,
        method: 'GET',
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UpstreamError);
      expect((err as UpstreamError).code).toBe(ADDRESS_NOT_ALLOWED_CODE);
    } finally {
      await second.close();
    }
    expect(seenHosts.length).toBe(requestsBefore);
  });

  it('resolves once per connection and reuses the connection for further requests', async () => {
    answers = { 'keepalive.test': [ALLOWED] };
    const d = createUpstreamDispatcher(
      { mode: 'insecure', targets: 'public' },
      { resolveHost, connections: 1 },
    );
    try {
      const url = `https://keepalive.test:${port}/`;
      await upstreamFetch(d, { url, method: 'GET' });
      const afterFirst = lookups.filter((name) => name === 'keepalive.test').length;
      // Even if the name changes now, the established (checked) connection is what is used.
      answers = { 'keepalive.test': ['10.0.0.1'] };
      const res = await upstreamFetch(d, { url, method: 'GET' });
      expect(res.body).toBe('reached');
      expect(lookups.filter((name) => name === 'keepalive.test').length).toBe(afterFirst);
    } finally {
      await d.close();
    }
  });

  it('reads a certificate through the guard for an allowed host', async () => {
    answers = { 'pve.allowed.test': [ALLOWED] };
    const peer = await inspectPeerCertificate(`https://pve.allowed.test:${port}/`, {
      targets: 'public',
      resolveHost,
    });
    expect(peer.certificate.fingerprintSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('reports a failed verification with the certificate of an allowed host', async () => {
    answers = { 'pve.allowed.test': [ALLOWED] };
    const d = createUpstreamDispatcher({ mode: 'system', targets: 'public' }, { resolveHost });
    try {
      const err = await upstreamFetch(d, {
        url: `https://pve.allowed.test:${port}/`,
        method: 'GET',
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UpstreamError);
      expect((err as UpstreamError).kind).toBe('tls');
      expect((err as UpstreamError).certificate?.fingerprintSha256).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await d.close();
    }
  });
});
