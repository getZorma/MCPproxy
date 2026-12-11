import { History } from 'lucide-react';
import type { Metadata } from 'next';
import { AuditFilters } from '@/components/audit/audit-filters';
import { OwnCallTable } from '@/components/audit/own-call-table';
import { AuditPager } from '@/components/audit/pager';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { getServices } from '@/lib/server/container';
import { requireUser } from '@/lib/server/session';
import { parseAuditQuery, toolCallFilter } from '@/lib/ui/audit-filters';
import { parseBack } from '@/lib/ui/audit-paging';
import { toOwnCallView } from '@/lib/ui/audit-rows';
import type { SearchParams } from '@/lib/ui/search-params';

export const metadata: Metadata = { title: 'My activity' };

const PAGE_SIZE = 50;

/** The signed-in user's own tool calls. Denials are shown as "Denied" without a reason. */
export default async function MyActivityPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const { user } = await requireUser();
  const params = await searchParams;
  // Only these parameters mean something here; anything else in the URL is ignored.
  const query = parseAuditQuery({
    range: params.range,
    from: params.from,
    to: params.to,
    decision: params.decision,
    cursor: params.cursor,
    back: params.back,
  });
  const services = await getServices();

  // Only decision and time range apply here; the service pins the user.
  const { decision, ...filter } = toolCallFilter(query);
  const own = { ...(decision && { decision }), from: filter.from, to: filter.to };
  const current = { cursor: query.cursor, back: parseBack(query.back) };

  let result = await services.auditLog.listOwnToolCalls(user.id, own, {
    limit: PAGE_SIZE,
    cursor: query.cursor,
  });
  const notices = [...query.notices];
  if (!result.ok) {
    notices.push('The page position in the link was not valid; showing the newest calls.');
    result = await services.auditLog.listOwnToolCalls(user.id, own, { limit: PAGE_SIZE });
  }
  if (!result.ok) throw new Error(result.error.message);
  const views = result.value.items.map(toOwnCallView);
  const filtersActive = query.values.decision !== '' || query.values.range !== '';

  return (
    <div className="space-y-4">
      <PageHeader
        title="My activity"
        description="Your recent tool calls through the gateway. Times are UTC."
      />

      <AuditFilters
        pathname="/me/activity"
        fields={['decision', 'range']}
        values={query.values}
        clearHref="/me/activity"
        canClear={filtersActive}
      />

      {notices.length > 0 ? (
        <ul role="status" className="space-y-1 text-sm text-warning">
          {notices.map((notice) => (
            <li key={notice}>{notice}</li>
          ))}
        </ul>
      ) : null}

      <div className="overflow-hidden rounded-xl border border-border bg-surface shadow-surface">
        {views.length === 0 ? (
          <div className="p-4">
            <EmptyState
              icon={History}
              title={filtersActive ? 'Nothing matches these filters' : 'No activity yet'}
              description={
                filtersActive
                  ? 'Try a wider time range or clear the filters.'
                  : 'Calls you make with your tokens appear here.'
              }
            />
          </div>
        ) : (
          <OwnCallTable views={views} caption="My tool calls" />
        )}
      </div>

      <AuditPager
        label="My tool calls"
        pathname="/me/activity"
        searchParams={params}
        current={current}
        nextCursor={result.value.nextCursor}
      />
    </div>
  );
}
