import { getDb, getPool, isSchemaCurrent } from '@zorma/db';
import { getRuntime } from '@zorma/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

declare module '@zorma/shared' {
  interface ZormaRuntime {
    /** Set once the newest known migration was seen applied (migrations only move forward). */
    schemaCurrent?: boolean;
  }
}

/**
 * Readiness: the database answers and every migration this build knows about is applied.
 * Reasons are generic; details go to the server log only.
 */
export async function GET() {
  const headers = { 'cache-control': 'no-store' };
  const state = getRuntime();
  try {
    await getPool().query('SELECT 1');
    if (!state.schemaCurrent) {
      if (!(await isSchemaCurrent(getDb()))) {
        console.error('readiness check failed: database migrations are pending');
        return Response.json(
          { status: 'unavailable', reason: 'migrations_pending' },
          { status: 503, headers },
        );
      }
      state.schemaCurrent = true;
    }
    return Response.json({ status: 'ok' }, { headers });
  } catch (error) {
    console.error(
      'readiness check failed: database unreachable',
      error instanceof Error ? error.name : typeof error,
    );
    return Response.json(
      { status: 'unavailable', reason: 'database_unreachable' },
      { status: 503, headers },
    );
  }
}
