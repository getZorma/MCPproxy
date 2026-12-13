import { getSession } from '@/lib/server/session';
import { getUpdateOverview } from '@/lib/server/updates';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * State of the update check and of a running update, for the Updates section while an update is
 * in progress. A route handler instead of a Server Action on purpose: during an update the app
 * restarts as a new build, and the Server Action ids of the old page no longer exist there, while
 * this URL does. Admins only; everyone else gets the same 404 as for a page that does not exist.
 */
export async function GET() {
  const headers = { 'cache-control': 'no-store' };
  const current = await getSession();
  if (!current || current.session.mfaAt === null || current.session.role !== 'admin') {
    return Response.json({ error: 'Not found' }, { status: 404, headers });
  }
  return Response.json(await getUpdateOverview(), { headers });
}
