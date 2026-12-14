import { getConfig } from '@zorma/shared';
import type { NextRequest } from 'next/server';
import { getServices } from '@/lib/server/container';
import { actorFor, getRequestMeta } from '@/lib/server/request';
import { ROUTES } from '@/lib/server/routes';
import { getSession } from '@/lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The URL never leaves this response: no caching, and no `Referer` with the code or state on the
 * page the browser goes to next.
 */
const HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

/** A redirect to a path of this dashboard; the target never comes from the request. */
function redirectTo(path: string): Response {
  return new Response(null, {
    status: 303,
    headers: { ...HEADERS, Location: new URL(path, getConfig().publicBaseUrl).href },
  });
}

/**
 * Redirect URI of upstream OAuth authorizations (`<PUBLIC_BASE_URL>/oauth/upstream/callback`).
 * The authorization server sends the browser here with `code` and `state` (or `error`). A normal
 * dashboard route: `proxy.ts` applies the host and IP checks and sends a browser without session
 * cookie to `/login`. The service finishes the request only for the signed-in user who started
 * it; this handler only turns the outcome into a redirect to the server's settings page with a
 * result marker (`?oauth=authorized|denied|failed`). Nothing from the query is reflected, and
 * nothing is logged.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const current = await getSession();
  if (!current || current.session.mfaAt === null) return redirectTo(ROUTES.login);
  const { session } = current;
  const actor = actorFor(
    { id: session.userId, username: session.username, role: session.role },
    await getRequestMeta(),
  );
  const params = request.nextUrl.searchParams;
  const services = await getServices();
  const result = await services.upstreamOAuth.complete(actor, {
    state: params.get('state'),
    code: params.get('code'),
    error: params.get('error'),
    iss: params.get('iss'),
  });
  if (!result.ok) {
    return redirectTo(
      session.role === 'admin' ? '/servers?oauth=failed' : '/me/servers?oauth=failed',
    );
  }
  const { slug, owned, outcome } = result.value;
  const base = owned ? '/me/servers' : '/servers';
  return redirectTo(`${base}/${encodeURIComponent(slug)}/settings?oauth=${outcome}`);
}
