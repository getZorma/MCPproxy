import { getConfig } from '@zorma/shared';
import { NextResponse, type NextRequest } from 'next/server';
import { buildCsp, generateNonce } from '@/lib/security/csp';
import { baseSecurityHeaders, checkDashboardRequest } from '@/lib/security/guard';

/**
 * Edge for dashboard routes: host, IP allow-list and CSRF checks, a per-request CSP nonce and
 * security headers. `/mcp/*` (its own checks live in the gateway), `/api/health/*` and static
 * assets are not matched. Runs on Node.js (Next.js 16 `proxy.ts`).
 *
 * Do not use Next's `has`/`missing` prefetch exclusion here: a forged prefetch header would then
 * skip the checks below.
 */
export function proxy(request: NextRequest): NextResponse {
  const settings = getConfig();

  const rejection = checkDashboardRequest(request.method, request.headers, settings);
  if (rejection) {
    return new NextResponse(rejection.body, {
      status: rejection.status,
      headers: { ...baseSecurityHeaders(), 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  // ---------------------------------------------------------------------------------------
  // SESSION HOOK (not implemented here). The optimistic session check goes at this point:
  // "no session cookie on a protected path -> redirect to /login" (and the reverse for
  // /login and /setup). It must only look at cookie presence; the real validation happens
  // in server components and actions via the session service. A redirect built here must
  // carry the headers from `baseSecurityHeaders()` and use `settings.publicBaseUrl`, never
  // `request.url`, as the base.
  // ---------------------------------------------------------------------------------------

  const nonce = generateNonce();
  const csp = buildCsp(nonce, { development: process.env.NODE_ENV === 'development' });

  // Next.js reads the nonce from the *request* CSP header and applies it to its own scripts.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  for (const [name, value] of Object.entries(baseSecurityHeaders())) {
    response.headers.set(name, value);
  }
  return response;
}

export const config = {
  // Everything except: /mcp (own checks), /api/health, /_next and a few well-known static files
  // at the root. Deliberately not "anything with a dot": a dashboard path may contain one.
  matcher: [
    '/((?!mcp(?:/|$)|api/health(?:/|$)|_next/|favicon\\.ico$|icon\\.svg$|apple-icon\\.png$|robots\\.txt$).*)',
  ],
};
