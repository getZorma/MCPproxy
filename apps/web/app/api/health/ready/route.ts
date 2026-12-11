import { getPool } from '@zorma/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Readiness: the database answers. Errors are not echoed to the client. */
export async function GET() {
  const headers = { 'cache-control': 'no-store' };
  try {
    await getPool().query('SELECT 1');
    return Response.json({ status: 'ok' }, { headers });
  } catch (error) {
    console.error('readiness check failed', error);
    return Response.json({ status: 'unavailable' }, { status: 503, headers });
  }
}
