import { clientIp, hostAllowed, ipInCidrs } from '@zorma/shared';

export type CheckStatus = 'ok' | 'warning' | 'problem' | 'info';

export interface DiagnosticCheck {
  id: string;
  label: string;
  /** What the app sees or derived. Plain text. */
  value: string;
  status: CheckStatus;
  /** Plain-language hint, only when something looks wrong. */
  hint?: string;
}

/** Ranges that are never a client on the public internet. */
const NON_PUBLIC = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
];

export function isNonPublicIp(ip: string): boolean {
  return ipInCidrs(ip, NON_PUBLIC);
}

export interface ProxyInput {
  /** Request headers as received (only `host`, `x-forwarded-for` and `x-forwarded-host` are read). */
  headers: Headers;
  publicBaseUrl: string;
  trustedProxyHops: number;
}

const show = (value: string | null | undefined, max = 200): string =>
  value === null || value === undefined || value === '' ? 'not sent' : value.slice(0, max);

/**
 * What the app derives from the current request, with a hint when it looks like the reverse
 * proxy is not set up as the deployment notes require. Pure; the admin page feeds it the
 * request headers.
 */
export function diagnoseProxy({
  headers,
  publicBaseUrl,
  trustedProxyHops,
}: ProxyInput): DiagnosticCheck[] {
  const checks: DiagnosticCheck[] = [];
  const xff = headers.get('x-forwarded-for');
  const entries = xff ? xff.split(',').length : 0;
  const ip = clientIp(headers, trustedProxyHops);

  // Client address
  if (trustedProxyHops < 1) {
    checks.push({
      id: 'client-ip',
      label: 'Client IP seen by the app',
      value: 'unknown',
      status: 'warning',
      hint: 'TRUSTED_PROXY_HOPS is 0, so the app cannot know client addresses: audit rows, rate limits and the optional dashboard allow-list will not have one. Set it to the number of reverse proxies in front of the app (normally 1).',
    });
  } else if (ip === null) {
    checks.push({
      id: 'client-ip',
      label: 'Client IP seen by the app',
      value: xff ? 'unusable' : 'unknown',
      status: 'problem',
      hint: xff
        ? `X-Forwarded-For has ${entries} entr${entries === 1 ? 'y' : 'ies'} but the one ${trustedProxyHops} from the right is not an IP address, or the header is longer than ${trustedProxyHops === 1 ? 'one proxy' : `${trustedProxyHops} proxies`} should produce. Check TRUSTED_PROXY_HOPS against the number of proxies in front of the app.`
        : 'No X-Forwarded-For header arrived. Make the reverse proxy send it (set it to the connecting client’s address), or requests are reaching the app directly, bypassing the proxy.',
    });
  } else if (isNonPublicIp(ip)) {
    checks.push({
      id: 'client-ip',
      label: 'Client IP seen by the app',
      value: ip,
      status: 'warning',
      hint: 'This is a private or loopback address. If you are connecting from outside your own network, the proxy is probably not forwarding the real client address (it forwards its own), or TRUSTED_PROXY_HOPS counts too many proxies. Audit rows would then record the proxy instead of the client.',
    });
  } else {
    checks.push({ id: 'client-ip', label: 'Client IP seen by the app', value: ip, status: 'ok' });
  }

  checks.push({
    id: 'xff',
    label: 'X-Forwarded-For as received',
    value: show(xff),
    status: 'info',
    ...(entries > trustedProxyHops && trustedProxyHops >= 1
      ? {
          hint: `The header has ${entries} entries but only the last ${trustedProxyHops} come from trusted proxies; the others were supplied by the client and are ignored. That is expected when a client sends its own header and the proxy appends to it. The proxy should overwrite the header with the connecting address.`,
          status: 'info' as const,
        }
      : {}),
  });

  checks.push({
    id: 'hops',
    label: 'Trusted proxy hops',
    value: String(trustedProxyHops),
    status: 'info',
  });

  // Host
  const host = headers.get('host');
  const matches = hostAllowed(headers, publicBaseUrl);
  const publicHost = new URL(publicBaseUrl).host;
  checks.push({
    id: 'host',
    label: 'Host header',
    value: show(host),
    status: matches ? 'ok' : 'problem',
    ...(matches
      ? {}
      : {
          hint: `The request does not match the public URL (${publicHost}). The reverse proxy must forward the original Host header and must not append to X-Forwarded-Host. Requests like this are normally refused with 421, so seeing this page means a check was bypassed.`,
        }),
  });
  checks.push({
    id: 'host-match',
    label: 'Host matches the public URL',
    value: matches ? 'yes' : 'no',
    status: matches ? 'ok' : 'problem',
  });

  // Scheme of the public URL
  const https = new URL(publicBaseUrl).protocol === 'https:';
  checks.push({
    id: 'https',
    label: 'Public URL uses https',
    value: https ? 'yes' : 'no',
    status: https ? 'ok' : 'warning',
    ...(https
      ? {}
      : {
          hint: 'The public URL is plain http, so session cookies are not marked Secure and tokens travel unencrypted. That is only acceptable for local development. Terminate TLS at the reverse proxy and set PUBLIC_BASE_URL to the https address.',
        }),
  });

  return checks;
}
