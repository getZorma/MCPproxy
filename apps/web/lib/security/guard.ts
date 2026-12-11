import { clientIp, hostAllowed, ipInCidrs, sameOrigin, type AppConfig } from '@zorma/shared';

export interface Rejection {
  status: 403 | 421;
  body: string;
}

/** Methods that cannot change state; everything else needs a same-origin `Origin` header. */
const SAFE_METHODS = new Set(['GET', 'HEAD']);

/**
 * Edge checks for dashboard requests, in this order:
 *
 * 1. `Host` must be the public host (421 otherwise), which also stops DNS rebinding and
 *    host-header poisoning.
 * 2. `ADMIN_ALLOWED_CIDRS`, if set, against the client IP taken from `X-Forwarded-For`
 *    (see `clientIp`). An unknown client IP is denied.
 * 3. Anything but GET/HEAD needs an `Origin` equal to the public origin. Next.js checks `Origin`
 *    against `Host` for Server Actions, but lets a request with no `Origin` through and trusts
 *    whatever `Host` says; this closes both gaps and covers every dashboard route, not only
 *    actions.
 *
 * Returns `null` when the request may proceed. Reasons are not echoed to the client.
 */
export function checkDashboardRequest(
  method: string,
  headers: Headers,
  config: Pick<AppConfig, 'publicBaseUrl' | 'trustedProxyHops' | 'adminAllowedCidrs'>,
): Rejection | null {
  if (!hostAllowed(headers, config.publicBaseUrl)) {
    return { status: 421, body: 'Misdirected Request' };
  }
  if (config.adminAllowedCidrs) {
    const ip = clientIp(headers, config.trustedProxyHops);
    if (!ipInCidrs(ip, config.adminAllowedCidrs)) return { status: 403, body: 'Forbidden' };
  }
  if (!SAFE_METHODS.has(method.toUpperCase()) && !sameOrigin(headers, config.publicBaseUrl)) {
    return { status: 403, body: 'Forbidden' };
  }
  return null;
}

/** Headers set on every dashboard response, including rejections. */
export function baseSecurityHeaders(): Record<string, string> {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    // Dashboard pages are per-user; neither browsers nor intermediaries may keep them.
    'Cache-Control': 'no-store',
    // Legacy equivalent of CSP frame-ancestors for old browsers.
    'X-Frame-Options': 'DENY',
  };
}
