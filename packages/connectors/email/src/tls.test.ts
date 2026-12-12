import { once } from 'node:events';
import { createServer } from 'node:tls';
import type { Server } from 'node:tls';
import { formatFingerprint } from '@zorma/connector-sdk';
import type { UpstreamTls } from '@zorma/connector-sdk';
import { createTestCertificates } from '@zorma/connector-sdk/testing';
import type { TestCertificates } from '@zorma/connector-sdk/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { EmailClient } from './client.ts';
import { EmailError } from './errors.ts';
import { createFakeClient, startFakeMail } from './testing.ts';
import type { FakeMail, FakeMailOptions } from './testing.ts';
import { connectTls, createTlsPolicy } from './tls.ts';

const certs = createTestCertificates({ hosts: ['127.0.0.1', 'localhost'] });
const otherCa = createTestCertificates({ hosts: ['127.0.0.1'] });
const otherHost = createTestCertificates({ hosts: ['mail.example.test'] });

async function emailError(p: Promise<unknown>): Promise<EmailError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(EmailError);
  return err as EmailError;
}

describe('createTlsPolicy', () => {
  it('normalises the setting with the SDK validator', () => {
    const pinned = createTlsPolicy({
      mode: 'pinned',
      fingerprintSha256: formatFingerprint(certs.leaf.fingerprintSha256),
    });
    expect(pinned.tls).toEqual({ mode: 'pinned', fingerprintSha256: certs.leaf.fingerprintSha256 });
    expect(createTlsPolicy({ mode: 'system', caPem: 'x' }).tls).toEqual({ mode: 'system' });
  });

  it('refuses invalid settings as an instance configuration error', () => {
    for (const tls of [
      { mode: 'pinned', fingerprintSha256: 'abc' },
      { mode: 'pinned' },
      { mode: 'custom_ca', caPem: 'not a pem' },
      { mode: 'bogus' },
    ] as UpstreamTls[]) {
      expect(() => createTlsPolicy(tls)).toThrow(EmailError);
    }
  });

  it('sends SNI for host names only and never enables native rejection', () => {
    const policy = createTlsPolicy({ mode: 'custom_ca', caPem: certs.ca.certPem });
    expect(policy.connectOptions('127.0.0.1')).not.toHaveProperty('servername');
    expect(policy.connectOptions('::1')).not.toHaveProperty('servername');
    expect(policy.connectOptions('mail.example.test')).toMatchObject({
      servername: 'mail.example.test',
      ca: certs.ca.certPem.trim(),
      rejectUnauthorized: false,
    });
    expect(createTlsPolicy({ mode: 'system' }).connectOptions('a.example.test')).not.toHaveProperty(
      'ca',
    );
  });
});

describe('connectTls against a plain TLS server', () => {
  let server: Server;
  let port: number;
  const make = (c: TestCertificates) => {
    const s = createServer({ cert: c.leaf.certPem, key: c.leaf.keyPem }, (sock) => {
      sock.on('error', () => undefined);
    });
    return s;
  };
  beforeAll(async () => {
    server = make(certs);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => {
    server.close();
  });

  const connect = (
    tls: UpstreamTls,
    extra: { timeoutMs?: number; signal?: AbortSignal; host?: string } = {},
  ) =>
    connectTls(createTlsPolicy(tls), {
      host: extra.host ?? '127.0.0.1',
      port,
      protocol: 'imap',
      timeoutMs: extra.timeoutMs ?? 3_000,
      signal: extra.signal,
    });

  it.each([
    ['custom_ca', { mode: 'custom_ca', caPem: certs.ca.certPem }],
    ['pinned', { mode: 'pinned', fingerprintSha256: certs.leaf.fingerprintSha256 }],
    ['insecure', { mode: 'insecure' }],
  ] as [string, UpstreamTls][])('accepts in %s mode and reports the leaf', async (_, tls) => {
    const { socket, certificate } = await connect(tls);
    expect(certificate.fingerprintSha256).toBe(certs.leaf.fingerprintSha256);
    socket.destroy();
  });

  it.each([
    ['system', { mode: 'system' }, /not trusted/],
    ['custom_ca with another CA', { mode: 'custom_ca', caPem: otherCa.ca.certPem }, /not trusted/],
    [
      'pinned with another fingerprint',
      { mode: 'pinned', fingerprintSha256: otherCa.leaf.fingerprintSha256 },
      /pinned fingerprint/,
    ],
  ] as [string, UpstreamTls, RegExp][])(
    'refuses %s with the presented certificate',
    async (_, tls, message) => {
      const err = await emailError(connect(tls));
      expect(err.code).toBe('tls_error');
      expect(err.protocol).toBe('imap');
      expect(err.message).toMatch(message);
      expect(err.certificate?.fingerprintSha256).toBe(certs.leaf.fingerprintSha256);
      expect(err.details).toMatchObject({ fingerprint_sha256: certs.leaf.fingerprintSha256 });
    },
  );

  it('checks the host name in custom_ca mode but not in pinned mode', async () => {
    const s = make(otherHost);
    s.listen(0, '127.0.0.1');
    await once(s, 'listening');
    const p = (s.address() as { port: number }).port;
    try {
      const policy = createTlsPolicy({ mode: 'custom_ca', caPem: otherHost.ca.certPem });
      const err = await emailError(
        connectTls(policy, { host: '127.0.0.1', port: p, protocol: 'smtp', timeoutMs: 3_000 }),
      );
      expect(err.details?.reason).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
      const ok = await connectTls(
        createTlsPolicy({ mode: 'pinned', fingerprintSha256: otherHost.leaf.fingerprintSha256 }),
        { host: '127.0.0.1', port: p, protocol: 'smtp', timeoutMs: 3_000 },
      );
      ok.socket.destroy();
    } finally {
      s.close();
    }
  });

  it('honours an aborted signal and maps refused connections', async () => {
    const ac = new AbortController();
    ac.abort();
    expect((await emailError(connect({ mode: 'insecure' }, { signal: ac.signal }))).code).toBe(
      'cancelled',
    );
    const refused = await connectTls(createTlsPolicy({ mode: 'insecure' }), {
      host: '127.0.0.1',
      port: 1,
      protocol: 'imap',
      timeoutMs: 3_000,
    }).catch((e: unknown) => e);
    expect((refused as { code?: string }).code).toBe('ECONNREFUSED');
  });
});

describe.each(['tls', 'starttls'] as const)(
  'certificate policy on both servers (%s)',
  (security) => {
    let fake: FakeMail;
    const clients: EmailClient[] = [];
    beforeAll(async () => {
      fake = await startFakeMail({
        imapSecurity: security,
        smtpSecurity: security,
        certificates: certs,
      });
    });
    afterAll(async () => {
      await Promise.all(clients.map((c) => c.close()));
      await fake.close();
    });
    beforeEach(() => {
      fake.stats.credentialsSeen = false;
    });
    const client = (tls: UpstreamTls, f = fake) => {
      const c = createFakeClient(f, { tls });
      clients.push(c);
      return c;
    };
    const run = (c: EmailClient, protocol: 'imap' | 'smtp') =>
      protocol === 'imap' ? c.imapInfo() : c.verifySmtp();

    describe.each(['imap', 'smtp'] as const)('%s', (protocol) => {
      it.each([
        ['custom_ca', () => ({ mode: 'custom_ca', caPem: certs.ca.certPem })],
        ['pinned', () => ({ mode: 'pinned', fingerprintSha256: certs.leaf.fingerprintSha256 })],
        ['insecure', () => ({ mode: 'insecure' })],
      ] as [string, () => UpstreamTls][])('connects in %s mode', async (_, tls) => {
        const c = client(tls());
        await run(c, protocol);
        expect(c.observedCertificate(protocol)?.fingerprintSha256).toBe(
          certs.leaf.fingerprintSha256,
        );
      });

      it.each([
        ['system (test CA not trusted)', () => ({ mode: 'system' }), /not trusted/],
        [
          'custom_ca with the wrong CA',
          () => ({ mode: 'custom_ca', caPem: otherCa.ca.certPem }),
          /not trusted/,
        ],
        [
          'pinned with the wrong fingerprint',
          () => ({ mode: 'pinned', fingerprintSha256: otherCa.leaf.fingerprintSha256 }),
          /pinned fingerprint/,
        ],
      ] as [string, () => UpstreamTls, RegExp][])(
        'refuses %s before any credential is sent',
        async (_, tls, message) => {
          const c = client(tls());
          const err = await emailError(run(c, protocol));
          expect(err.code).toBe('tls_error');
          expect(err.protocol).toBe(protocol);
          expect(err.message).toMatch(message);
          expect(err.certificate?.fingerprintSha256).toBe(certs.leaf.fingerprintSha256);
          expect(err.certificate?.issuer).toContain('CN=');
          expect(fake.stats.credentialsSeen).toBe(false);
          expect(c.observedCertificate(protocol)).toBeUndefined();
        },
      );
    });

    it('checks the host name in custom_ca mode, not in pinned mode', async () => {
      const f = await startFakeMail({
        imapSecurity: security,
        smtpSecurity: security,
        certificates: otherHost,
        seed: false,
      });
      try {
        for (const protocol of ['imap', 'smtp'] as const) {
          f.stats.credentialsSeen = false;
          const err = await emailError(
            run(client({ mode: 'custom_ca', caPem: otherHost.ca.certPem }, f), protocol),
          );
          expect(err.code).toBe('tls_error');
          expect(err.details?.reason).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
          expect(f.stats.credentialsSeen).toBe(false);
          await run(
            client({ mode: 'pinned', fingerprintSha256: otherHost.leaf.fingerprintSha256 }, f),
            protocol,
          );
        }
      } finally {
        await f.close();
      }
    });

    it('refuses an SMTP certificate that differs from the pin while IMAP connects', async () => {
      const f = await startFakeMail({
        imapSecurity: security,
        smtpSecurity: security,
        certificates: certs,
        smtpCertificates: otherCa,
        seed: false,
      });
      try {
        const c = client(f.tls('pinned'), f);
        await c.imapInfo();
        f.stats.credentialsSeen = false;
        const err = await emailError(c.verifySmtp());
        expect(err.code).toBe('tls_error');
        expect(err.details?.reason).toBe('PIN_MISMATCH');
        expect(err.certificate?.fingerprintSha256).toBe(otherCa.leaf.fingerprintSha256);
        expect(f.stats.credentialsSeen).toBe(false);
      } finally {
        await f.close();
      }
    });
  },
);

describe('STARTTLS is required', () => {
  const cases: [string, FakeMailOptions, 'imap' | 'smtp'][] = [
    [
      'IMAP without STARTTLS',
      { imapSecurity: 'starttls', imapCapabilities: { starttls: false } },
      'imap',
    ],
    [
      'IMAP without STARTTLS that would accept a plaintext login',
      {
        imapSecurity: 'starttls',
        imapCapabilities: { starttls: false, loginDisabledBeforeTls: false },
      },
      'imap',
    ],
    [
      'SMTP without STARTTLS',
      { smtpSecurity: 'starttls', smtpCapabilities: { starttls: false } },
      'smtp',
    ],
  ];
  it.each(cases)('fails closed: %s', async (_, options, protocol) => {
    const fake = await startFakeMail({ ...options, certificates: certs, seed: false });
    const c = createFakeClient(fake);
    try {
      const err = await emailError(protocol === 'imap' ? c.imapInfo() : c.verifySmtp());
      expect(err.code).toBe('tls_error');
      expect(err.message).toMatch(/STARTTLS/);
      expect(fake.stats.credentialsSeen).toBe(false);
    } finally {
      await c.close();
      await fake.close();
    }
  });

  it('fails when the port speaks plaintext but implicit TLS is configured', async () => {
    const fake = await startFakeMail({
      imapSecurity: 'starttls',
      smtpSecurity: 'starttls',
      certificates: certs,
      seed: false,
    });
    const c = createFakeClient(fake, { config: { imapSecurity: 'tls', smtpSecurity: 'tls' } });
    try {
      for (const p of [c.imapInfo(), c.verifySmtp()]) {
        const err = await emailError(p);
        expect(['tls_error', 'timeout', 'unavailable']).toContain(err.code);
      }
      expect(fake.stats.credentialsSeen).toBe(false);
    } finally {
      await c.close();
      await fake.close();
    }
  });
});
