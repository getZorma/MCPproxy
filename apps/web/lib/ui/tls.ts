import type { TlsMode } from '@zorma/shared';

export const TLS_MODE_LABELS: Record<TlsMode, string> = {
  system: 'System trust store',
  custom_ca: 'Custom CA certificate',
  pinned: 'Pinned certificate fingerprint',
  insecure: 'Do not verify (insecure)',
};

/** The warning shown whenever certificate verification is switched off. */
export function insecureTlsWarning(host: string): string {
  const h = host.trim() || 'the server';
  return `Certificate verification is off: traffic to ${h} is encrypted, but the gateway cannot tell whether it is really talking to ${h}. Anyone who can intercept that network path can steal this server's API token and send or change commands, including destructive ones.`;
}

/** Extracts the host (without port) from a URL for display; empty when the URL is invalid. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** Normalises `AA:BB:..`, `aabb..` or `sha256//..` forms to lower-case hex without separators. */
export function normalizeFingerprint(input: string): string {
  return input
    .replace(/^sha-?256[:/=]*/i, '')
    .replace(/[\s:]/g, '')
    .toLowerCase();
}

export function isValidSha256Fingerprint(input: string): boolean {
  return /^[0-9a-f]{64}$/.test(normalizeFingerprint(input));
}

/** `ab:cd:…` uppercase colon form used when displaying a fingerprint. */
export function formatFingerprint(input: string): string {
  const hex = normalizeFingerprint(input).toUpperCase();
  return hex.match(/.{1,2}/g)?.join(':') ?? hex;
}

/**
 * Whether to offer the certificate the last failed TLS check saw: always when the server is not
 * pinned, and when it is pinned to a different certificate (the server's certificate was renewed).
 */
export function shouldOfferObservedFingerprint(
  tls: { mode: TlsMode; fingerprintSha256: string | null },
  observed: string | null,
): boolean {
  if (!observed) return false;
  if (tls.mode !== 'pinned') return true;
  return normalizeFingerprint(observed) !== normalizeFingerprint(tls.fingerprintSha256 ?? '');
}

export function looksLikePem(input: string): boolean {
  return /-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(input);
}

export interface TlsFormValue {
  mode: TlsMode;
  caPem: string;
  fingerprintSha256: string;
  acknowledgedInsecure: boolean;
}

/** Field-keyed errors for the connection security fieldset. */
export function validateTls(value: TlsFormValue): Record<string, string> {
  const errors: Record<string, string> = {};
  if (value.mode === 'custom_ca' && !looksLikePem(value.caPem)) {
    errors.caPem = 'Paste the CA certificate in PEM format (-----BEGIN CERTIFICATE-----).';
  }
  if (value.mode === 'pinned' && !isValidSha256Fingerprint(value.fingerprintSha256)) {
    errors.fingerprintSha256 = 'Enter the SHA-256 fingerprint: 64 hexadecimal characters.';
  }
  if (value.mode === 'insecure' && !value.acknowledgedInsecure) {
    errors.acknowledgedInsecure = 'Confirm that you accept this risk.';
  }
  return errors;
}
