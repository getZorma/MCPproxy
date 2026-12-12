import type { TlsMode } from '@zorma/shared';
import { normalizeFingerprint, type TlsFormValue } from './tls';

/** What the server actions accept for the TLS settings of one server. */
export interface TlsActionInput {
  mode: TlsMode;
  caPem?: string;
  fingerprintSha256?: string;
}

/** Only the fields that belong to the chosen mode, trimmed. */
export function toTlsInput(value: TlsFormValue): TlsActionInput {
  switch (value.mode) {
    case 'custom_ca':
      return { mode: 'custom_ca', caPem: value.caPem.trim() };
    case 'pinned':
      return { mode: 'pinned', fingerprintSha256: normalizeFingerprint(value.fingerprintSha256) };
    default:
      return { mode: value.mode };
  }
}

/**
 * Service field errors use dotted paths (`config.baseUrl`, `secrets.tokenSecret`); forms key their
 * errors by plain field name.
 */
export function stripFieldPrefixes(
  errors: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, message] of Object.entries(errors ?? {})) {
    out[key.replace(/^(config|secrets)\./, '')] = message;
  }
  return out;
}
