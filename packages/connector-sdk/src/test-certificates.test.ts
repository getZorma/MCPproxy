import { X509Certificate } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createTestCertificates } from './test-certificates.ts';

describe('createTestCertificates', () => {
  it('produces parseable, correctly chained certificates every time', () => {
    for (let i = 0; i < 300; i++) {
      const { ca, leaf } = createTestCertificates({ hosts: ['127.0.0.1', 'localhost', '::1'] });
      const caCert = new X509Certificate(ca.certPem);
      const leafCert = new X509Certificate(leaf.certPem);
      expect(caCert.ca).toBe(true);
      expect(leafCert.ca).toBe(false);
      expect(leafCert.checkIssued(caCert)).toBe(true);
      expect(leafCert.verify(caCert.publicKey)).toBe(true);
      expect(leafCert.checkHost('localhost')).toBe('localhost');
      expect(leafCert.checkIP('127.0.0.1')).toBe('127.0.0.1');
      expect(leafCert.checkIP('::1')).toBe('::1');
      expect(leaf.fingerprintSha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});
