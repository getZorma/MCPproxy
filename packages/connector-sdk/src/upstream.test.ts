import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:https';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestCertificates } from './test-certificates.ts';
import { createServer as createHttpServer } from 'node:http';
import {
  assertHttpsUrl,
  assertUpstreamUrl,
  createUpstreamDispatcher,
  formatFingerprint,
  inspectPeerCertificate,
  isNotTlsErrorCode,
  normalizeFingerprint,
  upstreamFetch,
  upstreamStream,
  UpstreamError,
  validateUpstreamTls,
} from './upstream.ts';
import type { UpstreamDispatcher } from './upstream.ts';
import type { UpstreamTls } from './types.ts';

const certs = createTestCertificates();
let server: Server;
let base: string;
let foreverClosed = 0;

beforeAll(async () => {
  server = createServer({ cert: certs.leaf.certPem, key: certs.leaf.keyPem }, (req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'https://example.invalid/' }).end();
    } else if (req.url === '/big') {
      res.writeHead(200);
      res.end('x'.repeat(10_000));
    } else if (req.url === '/slow') {
      setTimeout(() => res.end('late'), 2_000).unref();
    } else if (req.url === '/stream') {
      // Three chunks with quiet gaps, like an event stream.
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: 1\n\n');
      const t1 = setTimeout(() => res.write('data: 2\n\n'), 150);
      const t2 = setTimeout(() => res.end('data: 3\n\n'), 300);
      res.on('close', () => {
        clearTimeout(t1);
        clearTimeout(t2);
      });
    } else if (req.url === '/forever') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': open\n\n');
      const ping = setInterval(() => res.write(': ping\n\n'), 50);
      res.on('close', () => {
        clearInterval(ping);
        foreverClosed++;
      });
    } else if (req.url === '/echo-body') {
      const parts: Buffer[] = [];
      req.on('data', (c: Buffer) => parts.push(c));
      req.on('end', () => {
        res.writeHead(201, { 'content-type': 'application/octet-stream', 'x-seen': req.method! });
        res.end(Buffer.concat(parts));
      });
    } else if (req.url === '/empty') {
      res.writeHead(204).end();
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

async function withPlainServer(fn: (base: string) => Promise<void>): Promise<void> {
  const plain = createHttpServer((req, res) => {
    req.resume();
    req.on('end', () => res.writeHead(200).end(`plain ${req.method}`));
  });
  await new Promise<void>((resolve) => plain.listen(0, '127.0.0.1', resolve));
  try {
    await fn(`http://127.0.0.1:${(plain.address() as AddressInfo).port}`);
  } finally {
    plain.closeAllConnections();
    await new Promise((resolve) => plain.close(resolve));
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

  it('accepts plain http only with allowHttp', async () => {
    expect(assertUpstreamUrl('http://127.0.0.1:8080/mcp', { allowHttp: true }).protocol).toBe(
      'http:',
    );
    expect(() => assertUpstreamUrl('http://127.0.0.1:8080/mcp')).toThrow(/must use https:\/\//);
    expect(() => assertUpstreamUrl('ftp://127.0.0.1/', { allowHttp: true })).toThrow(
      /https:\/\/ or http:\/\//,
    );
    expect(() => assertUpstreamUrl('http://u:p@127.0.0.1/', { allowHttp: true })).toThrow(
      /credentials/,
    );
    await withPlainServer(async (plainBase) => {
      await withDispatcher({ mode: 'system' }, async (d) => {
        const res = await upstreamFetch(d, {
          url: `${plainBase}/x`,
          method: 'GET',
          allowHttp: true,
        });
        expect(res).toMatchObject({ status: 200, body: 'plain GET' });
        const stream = await upstreamStream(d, {
          url: `${plainBase}/x`,
          method: 'POST',
          allowHttp: true,
        });
        expect(await new Response(stream.body).text()).toBe('plain POST');
      });
      for (const strict of [
        { mode: 'custom_ca', caPem: certs.ca.certPem },
        { mode: 'pinned', fingerprintSha256: certs.leaf.fingerprintSha256 },
      ] satisfies UpstreamTls[]) {
        await withDispatcher(strict, async (d) => {
          const err = await failure(
            upstreamFetch(d, { url: `${plainBase}/x`, method: 'GET', allowHttp: true }),
          );
          expect(err.kind, strict.mode).toBe('tls_config');
          expect(err.message).toMatch(/needs an https:\/\/ upstream URL/);
        });
      }
    });
  });

  it('names a plain HTTP port behind an https URL instead of blaming the certificate', async () => {
    await withPlainServer(async (plainBase) => {
      const httpsUrl = `${plainBase.replace(/^http:/, 'https:')}/x`;
      for (const mode of ['system', 'insecure'] as const) {
        await withDispatcher({ mode }, async (d) => {
          const err = await failure(upstreamFetch(d, { url: httpsUrl, method: 'GET' }));
          expect(err.kind, mode).toBe('tls');
          expect(isNotTlsErrorCode(err.code), mode).toBe(true);
          expect(err.message).toMatch(/does not speak TLS on this port/);
          expect(err.certificate).toBeUndefined();
        });
      }
    });
    expect(isNotTlsErrorCode('ERR_SSL_WRONG_VERSION_NUMBER')).toBe(true);
    expect(isNotTlsErrorCode('SELF_SIGNED_CERT_IN_CHAIN')).toBe(false);
    expect(isNotTlsErrorCode(undefined)).toBe(false);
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

async function readAll(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!stream) return '';
  return new Response(stream).text();
}

describe('upstreamStream', () => {
  const tls: UpstreamTls = { mode: 'custom_ca', caPem: certs.ca.certPem };

  it('streams the body chunk by chunk, without a body deadline', async () => {
    await withDispatcher(tls, async (d) => {
      const res = await upstreamStream(d, {
        url: `${base}/stream`,
        method: 'GET',
        headersTimeoutMs: 1_000,
      });
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('text/event-stream');
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toBe('data: 1\n\n');
      let rest = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        rest += new TextDecoder().decode(value);
      }
      expect(rest).toBe('data: 2\n\ndata: 3\n\n');
    });
  });

  it('sends the body unchanged and returns error statuses as answers', async () => {
    await withDispatcher(tls, async (d) => {
      const bytes = new TextEncoder().encode('{"a":  1 }');
      const res = await upstreamStream(d, {
        url: `${base}/echo-body`,
        method: 'POST',
        body: bytes,
      });
      expect(res.status).toBe(201);
      expect(res.headers['x-seen']).toBe('POST');
      expect(await readAll(res.body)).toBe('{"a":  1 }');
      const empty = await upstreamStream(d, { url: `${base}/empty`, method: 'DELETE' });
      expect(empty.status).toBe(204);
      expect(empty.body).toBeNull();
    });
  });

  it('releases the upstream connection when the consumer cancels', async () => {
    await withDispatcher(tls, async (d) => {
      const before = foreverClosed;
      const res = await upstreamStream(d, { url: `${base}/forever`, method: 'GET' });
      const reader = res.body!.getReader();
      await reader.read();
      await reader.cancel();
      await expect.poll(() => foreverClosed, { timeout: 2_000 }).toBe(before + 1);
    });
  });

  it('aborts a running stream through the signal', async () => {
    await withDispatcher(tls, async (d) => {
      const before = foreverClosed;
      const ac = new AbortController();
      const res = await upstreamStream(d, {
        url: `${base}/forever`,
        method: 'GET',
        signal: ac.signal,
      });
      const reader = res.body!.getReader();
      await reader.read();
      ac.abort();
      const err = await failure(
        (async () => {
          for (;;) if ((await reader.read()).done) return;
        })(),
      );
      expect(err.kind).toBe('aborted');
      await expect.poll(() => foreverClosed, { timeout: 2_000 }).toBe(before + 1);
      const pre = new AbortController();
      pre.abort();
      const early = await failure(
        upstreamStream(d, { url: `${base}/`, method: 'GET', signal: pre.signal }),
      );
      expect(early.kind).toBe('aborted');
    });
  });

  it('times out when the headers do not arrive in time', async () => {
    await withDispatcher(tls, async (d) => {
      const err = await failure(
        upstreamStream(d, { url: `${base}/slow`, method: 'GET', headersTimeoutMs: 100 }),
      );
      expect(err.kind).toBe('timeout');
    });
  });

  it('refuses redirects, plain http and unreachable upstreams', async () => {
    await withDispatcher(tls, async (d) => {
      expect(
        (await failure(upstreamStream(d, { url: `${base}/redirect`, method: 'GET' }))).kind,
      ).toBe('redirect');
      expect(
        (await failure(upstreamStream(d, { url: 'http://127.0.0.1:1/', method: 'GET' }))).kind,
      ).toBe('invalid_url');
      const refused = await failure(
        upstreamStream(d, { url: 'https://127.0.0.1:1/', method: 'GET' }),
      );
      expect(refused.kind).toBe('network');
      expect(refused.code).toBe('ECONNREFUSED');
    });
  });

  it('enforces the TLS mode of the dispatcher', async () => {
    await withDispatcher({ mode: 'system' }, async (d) => {
      const err = await failure(upstreamStream(d, { url: `${base}/`, method: 'GET' }));
      expect(err.kind).toBe('tls');
      expect(err.certificate?.fingerprintSha256).toBe(certs.leaf.fingerprintSha256);
    });
    await withDispatcher(
      { mode: 'pinned', fingerprintSha256: certs.ca.fingerprintSha256 },
      async (d) => {
        const err = await failure(upstreamStream(d, { url: `${base}/`, method: 'GET' }));
        expect(err.kind).toBe('pin_mismatch');
      },
    );
  });

  it('refuses a private target under the public-only policy', async () => {
    await withDispatcher({ ...tls, targets: 'public' }, async (d) => {
      const err = await failure(upstreamStream(d, { url: `${base}/`, method: 'GET' }));
      expect(err.kind).toBe('network');
      expect(err.code).toBe('ADDRESS_NOT_ALLOWED');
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
