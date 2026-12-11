import { getConfig, newId } from '@zorma/shared';
import { NextResponse, type NextRequest } from 'next/server';
import { buildCsp, generateNonce } from '@/lib/security/csp';
import { baseSecurityHeaders, checkDashboardRequest } from '@/lib/security/guard';
import { sessionCookieName } from '@/lib/server/cookies';
import { REQUEST_ID_HEADER } from '@/lib/server/request-id';
import { isPublicPath, ROUTES } from '@/lib/server/routes';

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

  // Optimistic session check for page loads: only cookie presence, the real validation happens in
  // `requireUser()`. Other methods (Server Actions) go through; the action wrapper answers
  // `unauthenticated`. The reverse direction (signed in on /login → home) is left to the login
  // page, because only a validated session may decide it: an expired cookie would otherwise
  // bounce between /login and / forever.
  const isPageLoad = request.method === 'GET' || request.method === 'HEAD';
  const hasSessionCookie = request.cookies.has(sessionCookieName(settings));
  if (isPageLoad && !hasSessionCookie && !isPublicPath(request.nextUrl.pathname)) {
    const response = NextResponse.redirect(new URL(ROUTES.login, settings.publicBaseUrl), 303);
    for (const [name, value] of Object.entries(baseSecurityHeaders())) {
      response.headers.set(name, value);
    }
    return response;
  }

  // One id per request for logs and audit rows; a client-supplied value is never trusted.
  const requestId = newId();

  const nonce = generateNonce();
  const csp = buildCsp(nonce, { development: process.env.NODE_ENV === 'development' });

  // Next.js reads the nonce from the *request* CSP header and applies it to its own scripts.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set(REQUEST_ID_HEADER, requestId);
  requestHeaders.set('Content-Security-Policy', csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  response.headers.set(REQUEST_ID_HEADER, requestId);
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
