import { createPrivateKey, X509Certificate } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Rebuilds a PEM block from text whose line breaks may have been lost or changed (pasted into a
 * single-line input, CRLF, indentation): the header and footer are kept, the base64 body is
 * stripped of whitespace and wrapped at 64 characters again.
 */
export function normalizePem(text: string, labels: readonly string[]): string | undefined {
  for (const label of labels) {
    const re = new RegExp(
      `-----BEGIN ${label}-----([A-Za-z0-9+/=\\s]+?)-----END ${label}-----`,
      'm',
    );
    const m = re.exec(text);
    if (!m) continue;
    const body = m[1]!.replace(/\s+/g, '');
    if (body.length === 0) return undefined;
    const lines = body.match(/.{1,64}/g) ?? [];
    return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
  }
  return undefined;
}

export function parseCertificate(text: string): Parsed<X509Certificate> {
  const pem = normalizePem(text, ['CERTIFICATE']);
  if (!pem) return { ok: false, error: 'Paste the certificate in PEM form (BEGIN CERTIFICATE)' };
  try {
    return { ok: true, value: new X509Certificate(pem) };
  } catch {
    return { ok: false, error: 'The certificate could not be read' };
  }
}

export function parsePrivateKey(text: string): Parsed<KeyObject> {
  if (/BEGIN ENCRYPTED PRIVATE KEY/.test(text)) {
    return { ok: false, error: 'The private key is encrypted; export it without a passphrase' };
  }
  const pem = normalizePem(text, ['PRIVATE KEY', 'RSA PRIVATE KEY']);
  if (!pem) {
    return {
      ok: false,
      error: 'Paste the private key in PEM form (BEGIN PRIVATE KEY or BEGIN RSA PRIVATE KEY)',
    };
  }
  try {
    const key = createPrivateKey({ key: pem, format: 'pem' });
    if (key.asymmetricKeyType !== 'rsa') {
      return { ok: false, error: 'Microsoft Entra ID needs an RSA key' };
    }
    return { ok: true, value: key };
  } catch {
    return { ok: false, error: 'The private key could not be read' };
  }
}
