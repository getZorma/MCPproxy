import { TOOL_CALL_CSV_COLUMNS, csvRow, csvToStream } from '@zorma/core';
import type { NextRequest } from 'next/server';
import { adminEventFilter, filterParams, parseAuditQuery } from '@/lib/ui/audit-filters';
import { resolveToolCallFilter } from '@/lib/server/audit-query';
import { getServices } from '@/lib/server/container';
import { actorFor, getRequestMeta } from '@/lib/server/request';
import { getSession } from '@/lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** An export is bounded so one request cannot stream the table forever. */
const MAX_ROWS = 1_000_000;

const NO_STORE = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

function plain(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { ...NO_STORE, 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

/** Header only: an export whose `server` filter names no server. */
async function* headerOnly(columns: readonly string[]): AsyncGenerator<string, void, void> {
  yield csvRow(columns);
}

/**
 * CSV of the audit log under the filters of the page (same query parameters as `/audit`),
 * streamed in keyset batches. Admins only, checked here again: a route handler is not covered
 * by the layout's guard. Non-admins get the same 404 as every other admin page. Each export is
 * itself recorded as an admin event.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const current = await getSession();
  if (!current || current.session.mfaAt === null) return plain(401, 'Not signed in');
  const { session } = current;
  if (session.role !== 'admin') return plain(404, 'Not found');

  const services = await getServices();
  const actor = actorFor(
    { id: session.userId, username: session.username, role: session.role },
    await getRequestMeta(),
  );
  const query = parseAuditQuery(Object.fromEntries(request.nextUrl.searchParams));

  let rows: AsyncGenerator<string, void, void>;
  if (query.tab === 'admin-events') {
    const exported = services.auditLog.exportAdminEventsCsv(actor, adminEventFilter(query), {
      maxRows: MAX_ROWS,
    });
    if (!exported.ok) return plain(403, 'Forbidden');
    rows = exported.value;
  } else {
    const { filter, noMatch } = await resolveToolCallFilter(actor, query);
    if (noMatch) {
      rows = headerOnly(TOOL_CALL_CSV_COLUMNS);
    } else {
      const exported = services.auditLog.exportToolCallsCsv(actor, filter, { maxRows: MAX_ROWS });
      if (!exported.ok) return plain(403, 'Forbidden');
      rows = exported.value;
    }
  }

  await services.audit.recordAdminEvent({
    actor,
    action: 'audit.export',
    targetType: 'audit',
    targetId: query.tab,
    targetLabel: query.tab,
    diff: { filter: filterParams(query) },
  });

  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  return new Response(csvToStream(rows), {
    status: 200,
    headers: {
      ...NO_STORE,
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="audit-${query.tab}-${stamp}Z.csv"`,
    },
  });
}
