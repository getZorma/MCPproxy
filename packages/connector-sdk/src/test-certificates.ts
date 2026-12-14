import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import type { KeyObject } from 'node:crypto';

/**
 * Minimal X.509 generator for tests: a CA and a leaf certificate signed by it (ECDSA P-256,
 * SHA-256), built with `node:crypto` only. Never use these certificates outside tests.
 */

export interface TestKeyPair {
  certPem: string;
  keyPem: string;
  /** Lowercase hex SHA-256 of the DER certificate (no colons). */
  fingerprintSha256: string;
}

export interface TestCertificates {
  ca: TestKeyPair;
  /** Server certificate for `hosts`, signed by `ca`. */
  leaf: TestKeyPair;
}

export interface TestCertificateOptions {
  /** DNS names and IP addresses for the leaf's subjectAltName. Default `127.0.0.1`, `localhost`. */
  hosts?: string[];
  caCommonName?: string;
  leafCommonName?: string;
  /** Validity in days from now (default 30). */
  days?: number;
  /** Key type of the leaf (default `ec`, P-256). `rsa` (2048 bit) e.g. for client credentials. */
  leafKey?: 'ec' | 'rsa';
}

function length(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), length(content.length), content]);
}

const seq = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items));
const explicit = (n: number, inner: Buffer) => tlv(0xa0 + n, inner);
const octets = (b: Buffer) => tlv(0x04, b);
const bits = (b: Buffer, unused = 0) => tlv(0x03, Buffer.concat([Buffer.from([unused]), b]));
const bool = (v: boolean) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, 'utf8'));

function integer(b: Buffer): Buffer {
  const first = b[0] ?? 0;
  return tlv(0x02, first & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
}

function oid(dotted: string): Buffer {
  const arcs = dotted.split('.').map(Number);
  const out: number[] = [40 * arcs[0]! + arcs[1]!];
  for (const arc of arcs.slice(2)) {
    const chunk: number[] = [];
    let v = arc;
    do {
      chunk.unshift(v & 0x7f);
      v = Math.floor(v / 128);
    } while (v > 0);
    for (let i = 0; i < chunk.length - 1; i++) chunk[i]! |= 0x80;
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}

function time(d: Date): Buffer {
  const iso = d.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  // UTCTime for 1950-2049, GeneralizedTime otherwise (RFC 5280 4.1.2.5).
  return d.getUTCFullYear() < 2050
    ? tlv(0x17, Buffer.from(`${iso.slice(2)}Z`, 'ascii'))
    : tlv(0x18, Buffer.from(`${iso}Z`, 'ascii'));
}

const name = (cn: string) =>
  seq(set(seq(oid('2.5.4.10'), utf8('zorma test'))), set(seq(oid('2.5.4.3'), utf8(cn))));

const extension = (id: string, critical: boolean, value: Buffer) =>
  critical ? seq(oid(id), bool(true), octets(value)) : seq(oid(id), octets(value));

const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));

function keyId(publicKey: KeyObject): Buffer {
  return createHash('sha1')
    .update(publicKey.export({ type: 'spki', format: 'der' }))
    .digest();
}

function sanEntry(host: string): Buffer {
  const family = isIP(host);
  if (family === 4) return tlv(0x87, Buffer.from(host.split('.').map(Number)));
  if (family === 6) {
    const [head = '', tail = ''] = host.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    const groups = host.includes('::')
      ? [...h, ...Array<string>(8 - h.length - t.length).fill('0'), ...t]
      : h;
    return tlv(
      0x87,
      Buffer.from(groups.flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 0xff])),
    );
  }
  return tlv(0x82, Buffer.from(host, 'ascii'));
}

function buildCertificate(opts: {
  subject: string;
  issuer: string;
  publicKey: KeyObject;
  signingKey: KeyObject;
  issuerPublicKey: KeyObject;
  ca: boolean;
  hosts: string[];
  days: number;
}): string {
  const now = Date.now();
  const serial = randomBytes(16);
  // Positive and minimally encoded: high bit clear, first byte non-zero.
  serial[0] = (serial[0]! & 0x7f) | 0x40;
  const extensions: Buffer[] = [
    extension('2.5.29.19', true, opts.ca ? seq(bool(true)) : seq()),
    // keyUsage: CA = digitalSignature, keyCertSign, cRLSign; leaf = digitalSignature.
    extension(
      '2.5.29.15',
      true,
      opts.ca ? bits(Buffer.from([0x86]), 1) : bits(Buffer.from([0x80]), 7),
    ),
    extension('2.5.29.14', false, octets(keyId(opts.publicKey))),
    extension('2.5.29.35', false, seq(tlv(0x80, keyId(opts.issuerPublicKey)))),
  ];
  if (!opts.ca) {
    extensions.push(extension('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))));
    extensions.push(extension('2.5.29.17', false, seq(...opts.hosts.map(sanEntry))));
  }
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))),
    integer(serial),
    ECDSA_SHA256,
    name(opts.issuer),
    seq(time(new Date(now - 3_600_000)), time(new Date(now + opts.days * 86_400_000))),
    name(opts.subject),
    opts.publicKey.export({ type: 'spki', format: 'der' }),
    explicit(3, seq(...extensions)),
  );
  const signature = sign('sha256', tbs, opts.signingKey);
  const der = seq(tbs, ECDSA_SHA256, bits(signature));
  const b64 = der.toString('base64').replace(/.{64}/g, '$&\n');
  return `-----BEGIN CERTIFICATE-----\n${b64.trimEnd()}\n-----END CERTIFICATE-----\n`;
}

function pair(certPem: string, key: KeyObject): TestKeyPair {
  const fingerprintSha256 = new X509Certificate(certPem).fingerprint256
    .replace(/:/g, '')
    .toLowerCase();
  return {
    certPem,
    keyPem: key.export({ type: 'pkcs8', format: 'pem' }).toString(),
    fingerprintSha256,
  };
}

/** Generates a fresh CA and a leaf certificate for `hosts`, signed by that CA. */
export function createTestCertificates(options: TestCertificateOptions = {}): TestCertificates {
  const hosts = options.hosts ?? ['127.0.0.1', 'localhost'];
  const days = options.days ?? 30;
  const caCn = options.caCommonName ?? 'Zorma Test Root CA';
  const leafCn = options.leafCommonName ?? hosts[0] ?? 'localhost';
  const caKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const leafKeys =
    options.leafKey === 'rsa'
      ? generateKeyPairSync('rsa', { modulusLength: 2048 })
      : generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const caPem = buildCertificate({
    subject: caCn,
    issuer: caCn,
    publicKey: caKeys.publicKey,
    signingKey: caKeys.privateKey,
    issuerPublicKey: caKeys.publicKey,
    ca: true,
    hosts: [],
    days,
  });
  const leafPem = buildCertificate({
    subject: leafCn,
    issuer: caCn,
    publicKey: leafKeys.publicKey,
    signingKey: caKeys.privateKey,
    issuerPublicKey: caKeys.publicKey,
    ca: false,
    hosts,
    days,
  });
  return { ca: pair(caPem, caKeys.privateKey), leaf: pair(leafPem, leafKeys.privateKey) };
}
