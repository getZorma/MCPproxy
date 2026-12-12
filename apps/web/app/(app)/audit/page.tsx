import { buttonVariants } from '@heroui/styles';
import { Download, FileClock, SearchX } from 'lucide-react';
import type { Metadata } from 'next';
import { AdminEventTable } from '@/components/audit/admin-event-table';
import { AuditFilters, type AuditFilterField } from '@/components/audit/audit-filters';
import { AuditTabs } from '@/components/audit/audit-tabs';
import { AuditPager } from '@/components/audit/pager';
import { ToolCallTable } from '@/components/audit/tool-call-table';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { resolveToolCallFilter } from '@/lib/server/audit-query';
import { getServices } from '@/lib/server/container';
import { requireAdmin } from '@/lib/server/session';
import { adminEventFilter, filterParams, parseAuditQuery } from '@/lib/ui/audit-filters';
import { parseBack } from '@/lib/ui/audit-paging';
import { toAdminEventView, toToolCallView } from '@/lib/ui/audit-rows';
import type { SearchParams } from '@/lib/ui/search-params';

export const metadata: Metadata = { title: 'Audit log' };

const PAGE_SIZE = 50;

const TOOL_CALL_FIELDS: AuditFilterField[] = [
  'user',
  'server',
  'tool',
  'risk',
  'decision',
  'outcome',
  'range',
];
const ADMIN_EVENT_FIELDS: AuditFilterField[] = ['user', 'action', 'range'];

export default async function AuditPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requireAdmin();
  const params = await searchParams;
  const query = parseAuditQuery(params);
  const services = await getServices();
  const notices = [...query.notices];

  const current = { cursor: query.cursor, back: parseBack(query.back) };
  const request = { limit: PAGE_SIZE, cursor: query.cursor };
  const isCalls = query.tab === 'tool-calls';

  const [instances, list] = await Promise.all([
    isCalls ? services.instances.listInstances(actor, { includeDeleted: true }) : null,
    (async () => {
      if (isCalls) {
        const { filter, noMatch } = await resolveToolCallFilter(actor, query);
        if (noMatch) {
          notices.push(`No server with the name “${query.values.server}”.`);
          return { calls: [], events: [], next: null as string | null };
        }
        let result = await services.auditLog.listToolCalls(actor, filter, request);
        if (!result.ok) {
          notices.push('The page position in the link was not valid; showing the newest rows.');
          result = await services.auditLog.listToolCalls(actor, filter, { limit: PAGE_SIZE });
        }
        if (!result.ok) throw new Error(result.error.message);
        return {
          calls: result.value.items.map(toToolCallView),
          events: [],
          next: result.value.nextCursor,
        };
      }
      let result = await services.auditLog.listAdminEvents(actor, adminEventFilter(query), request);
      if (!result.ok) {
        notices.push('The page position in the link was not valid; showing the newest rows.');
        result = await services.auditLog.listAdminEvents(actor, adminEventFilter(query), {
          limit: PAGE_SIZE,
        });
      }
      if (!result.ok) throw new Error(result.error.message);
      return {
        calls: [],
        events: result.value.items.map(toAdminEventView),
        next: result.value.nextCursor,
      };
    })(),
  ]);

  const servers = instances?.ok
    ? instances.value.map((i) => ({ slug: i.slug, name: i.displayName }))
    : [];

  const hidden: Record<string, string> = isCalls ? {} : { tab: query.tab };
  const filtersActive = Object.entries(query.values).some(([, value]) => value !== '');
  const tabParams = isCalls ? '' : `?tab=${query.tab}`;
  const exportHref = `/audit/export?${new URLSearchParams(filterParams(query)).toString()}`;
  const rowCount = isCalls ? list.calls.length : list.events.length;
  const caption = isCalls ? 'Tool calls' : 'Admin events';

  return (
    <div className="space-y-4">
      <PageHeader
        title="Audit log"
        description="Every tool call through the gateway, allowed or denied, and every change made in the dashboard. Times are UTC. Values come from clients and upstream systems and are shown as plain text."
        actions={
          // A plain link: a prefetching <Link> would start the export in the background.
          <a href={exportHref} className={buttonVariants({ variant: 'secondary', size: 'md' })}>
            <Download className="size-4" aria-hidden />
            Export CSV
          </a>
        }
      />

      <AuditTabs active={query.tab} pathname="/audit" />

      <AuditFilters
        pathname="/audit"
        fields={isCalls ? TOOL_CALL_FIELDS : ADMIN_EVENT_FIELDS}
        values={query.values}
        hidden={hidden}
        servers={servers}
        userLabel={isCalls ? 'User' : 'Actor'}
        clearHref={`/audit${tabParams}`}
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
        {rowCount === 0 ? (
          <div className="p-4">
            {filtersActive || query.cursor ? (
              <EmptyState
                icon={SearchX}
                title="Nothing matches these filters"
                description="Try a different search, a wider time range, or clear the filters."
              />
            ) : (
              <EmptyState
                icon={FileClock}
                title={isCalls ? 'No tool calls yet' : 'No admin events yet'}
                description={
                  isCalls
                    ? 'Calls appear here as soon as a client uses a server endpoint.'
                    : 'Changes made in the dashboard are recorded here.'
                }
              />
            )}
          </div>
        ) : isCalls ? (
          <ToolCallTable views={list.calls} caption={caption} />
        ) : (
          <AdminEventTable views={list.events} caption={caption} />
        )}
      </div>

      <AuditPager
        label={caption}
        pathname="/audit"
        searchParams={params}
        current={current}
        nextCursor={list.next}
      />
    </div>
  );
}
