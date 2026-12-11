import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:https';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCertificates } from './test-certificates.ts';
import {
  assertHttpsUrl,
  createUpstreamDispatcher,
  formatFingerprint,
  inspectPeerCertificate,
  normalizeFingerprint,
  upstreamFetch,
  UpstreamError,
  validateUpstreamTls,
} from './upstream.ts';
import type { UpstreamDispatcher } from './upstream.ts';
import type { UpstreamTls } from './types.ts';

const certs = createTestCertificates();
let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer({ cert: certs.leaf.certPem, key: certs.leaf.keyPem }, (req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'https://example.invalid/' }).end();
    } else if (req.url === '/big') {
      res.writeHead(200);
      res.end('x'.repeat(10_000));
    } else if (req.url === '/slow') {
      setTimeout(() => res.end('late'), 2_000).unref();
    } else {
      res.writeHead(200, { 'content-type': 'text/plain' }).end(`hello ${req.method}`);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

async function withDispatcher<T>(tls: UpstreamTls, fn: (d: UpstreamDispatcher) => Promise<T>) {
  const d = createUpstreamDispatcher(tls);
  try {
    return await fn(d);
  } finally {
    await d.close();
  }
}

async function failure(p: Promise<unknown>): Promise<UpstreamError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(UpstreamError);
  return err as UpstreamError;
}

describe('upstream TLS modes', () => {
  it('system: rejects the self-signed chain and reports the presented certificate', async () => {
    await withDispatcher({ mode: 'system' }, async (d) => {
      const err = await failure(upstreamFetch(d, { url: `${base}/`, method: 'GET' }));
      expect(err.kind).toBe('tls');
      expect(err.code).toMatch(/CERT|SELF_SIGNED|UNABLE/);
      expect(err.certificate?.fingerprintSha256).toBe(certs.leaf.fingerprintSha256);
      expect(err.certificate?.issuer).toContain('Zorma Test Root CA');
    });
  });

  it('custom_ca: trusts the given CA and checks the hostname', async () => {
    await withDispatcher({ mode: 'custom_ca', caPem: certs.ca.certPem }, async (d) => {
      const res = await upstreamFetch(d, { url: `${base}/`, method: 'GET' });
      expect(res.status).toBe(200);
      expect(res.body).toBe('hello GET');
      expect(d.lastPeerCertificate()?.fingerprintSha256).toBe(certs.leaf.fingerprintSha256);
      // Further connections may resume the TLS session; the observed certificate must stay.
      await Promise.all(
        [1, 2, 3].map(() => upstreamFetch(d, { url: `${base}/slow2`, method: 'GET' })),
      );
      expect(d.lastPeerCertificate()?.fingerprintSha256).toBe(certs.leaf.fingerprintSha256);
    });
    const other = createTestCertificates();
    await withDispatcher({ mode: 'custom_ca', caPem: other.ca.certPem }, async (d) => {
      const err = await failure(upstreamFetch(d, { url: `${base}/`, method: 'GET' }));
      expect(err.kind).toBe('tls');
    });
  });

  it('custom_ca: rejects a certificate issued for another hostname', async () => {
    const wrongHost = createTestCertificates({ hosts: ['pve.invalid'] });
    const other = createServer(
      { cert: wrongHost.leaf.certPem, key: wrongHost.leaf.keyPem },
      (_q, r) => r.end('ok'),
    );
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    try {
      const url = `https://127.0.0.1:${(other.address() as AddressInfo).port}/`;
      await withDispatcher({ mode: 'custom_ca', caPem: wrongHost.ca.certPem }, async (d) => {
        const err = await failure(upstreamFetch(d, { url, method: 'GET' }));
        expect(err.kind).toBe('tls');
        expect(err.code).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
      });
      // Pinning ignores the hostname.
      await withDispatcher(
        { mode: 'pinned', fingerprintSha256: wrongHost.leaf.fingerprintSha256 },
        async (d) => expect((await upstreamFetch(d, { url, method: 'GET' })).body).toBe('ok'),
      );
    } finally {
      other.closeAllConnections();
      await new Promise((resolve) => other.close(resolve));
    }
  });

  it('pinned: accepts the matching leaf fingerprint regardless of chain', async () => {
    const pin = formatFingerprint(certs.leaf.fingerprintSha256);
    await withDispatcher({ mode: 'pinned', fingerprintSha256: pin }, async (d) => {
      const res = await upstreamFetch(d, { url: `${base}/`, method: 'POST', body: 'x' });
      expect(res.body).toBe('hello POST');
    });
  });

  it('pinned: refuses a different certificate and exposes what was observed', async () => {
    await withDispatcher(
      { mode: 'pinned', fingerprintSha256: certs.ca.fingerprintSha256 },
      async (d) => {
        const err = await failure(upstreamFetch(d, { url: `${base}/`, method: 'GET' }));
        expect(err.kind).toBe('pin_mismatch');
        expect(err.certificate?.fingerprintSha256).toBe(certs.leaf.fingerprintSha256);
      },
    );
  });

  it('insecure: still speaks TLS but skips verification', async () => {
    await withDispatcher({ mode: 'insecure' }, async (d) => {
      const res = await upstreamFetch(d, { url: `${base}/`, method: 'GET' });
      expect(res.status).toBe(200);
      expect(d.lastPeerCertificate()?.selfIssued).toBe(false);
    });
  });

  it('never changes the process-wide TLS default', async () => {
    expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
    await withDispatcher({ mode: 'insecure' }, (d) =>
      upstreamFetch(d, { url: `${base}/`, method: 'GET' }),
    );
    expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
    await expect(fetch(`${base}/`)).rejects.toThrow();
  });

  it('validates the TLS settings', () => {
    expect(() => validateUpstreamTls({ mode: 'pinned' })).toThrow(/fingerprint/);
    expect(() => validateUpstreamTls({ mode: 'custom_ca', caPem: 'nope' })).toThrow(/PEM/);
    expect(validateUpstreamTls({ mode: 'insecure', caPem: 'x' })).toEqual({ mode: 'insecure' });
    expect(normalizeFingerprint(formatFingerprint(certs.leaf.fingerprintSha256))).toBe(
      certs.leaf.fingerprintSha256,
    );
    expect(() => normalizeFingerprint('abc')).toThrow();
  });
});

describe('upstreamFetch', () => {
  const tls: UpstreamTls = { mode: 'custom_ca', caPem: certs.ca.certPem };

  it('refuses plain http and credentials in the URL', async () => {
    expect(() => assertHttpsUrl('http://127.0.0.1:8006')).toThrow(/https/);
    expect(() => assertHttpsUrl('https://u:p@127.0.0.1')).toThrow(/credentials/);
    await withDispatcher(tls, async (d) => {
      const err = await failure(upstreamFetch(d, { url: 'http://127.0.0.1:1/', method: 'GET' }));
      expect(err.kind).toBe('invalid_url');
    });
  });

  it('does not follow redirects', async () => {
    await withDispatcher(tls, async (d) => {
      const err = await failure(upstreamFetch(d, { url: `${base}/redirect`, method: 'GET' }));
      expect(err.kind).toBe('redirect');
    });
  });

  it('caps the response size', async () => {
    await withDispatcher(tls, async (d) => {
      const err = await failure(
        upstreamFetch(d, { url: `${base}/big`, method: 'GET', maxResponseBytes: 1_000 }),
      );
      expect(err.kind).toBe('too_large');
    });
  });

  it('times out and honours abort signals', async () => {
    await withDispatcher(tls, async (d) => {
      const timeout = await failure(
        upstreamFetch(d, { url: `${base}/slow`, method: 'GET', timeoutMs: 100 }),
      );
      expect(timeout.kind).toBe('timeout');
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 50);
      const aborted = await failure(
        upstreamFetch(d, { url: `${base}/slow`, method: 'GET', signal: ac.signal }),
      );
      expect(aborted.kind).toBe('aborted');
    });
  });

  it('reports connection failures as network errors', async () => {
    await withDispatcher(tls, async (d) => {
      const err = await failure(upstreamFetch(d, { url: 'https://127.0.0.1:1/', method: 'GET' }));
      expect(err.kind).toBe('network');
      expect(err.code).toBe('ECONNREFUSED');
    });
  });
});

describe('inspectPeerCertificate', () => {
  it('reads the leaf without trusting it', async () => {
    const peer = await inspectPeerCertificate(base);
    expect(peer.certificate.fingerprintSha256).toBe(certs.leaf.fingerprintSha256);
    expect(peer.certificate.subject).toContain('CN=127.0.0.1');
    expect(peer.authorizationError).toBeDefined();
  });
});
