import { FileClock, History } from 'lucide-react';
import type { Metadata } from 'next';
import { AdminEventTable } from '@/components/audit/admin-event-table';
import { OwnCallTable } from '@/components/audit/own-call-table';
import { AuditPager } from '@/components/audit/pager';
import { EmptyState } from '@/components/ui/empty-state';
import { Section } from '@/components/ui/section';
import { getServices } from '@/lib/server/container';
import { requireUser } from '@/lib/server/session';
import { parseBack } from '@/lib/ui/audit-paging';
import { toAdminEventView, toOwnCallView } from '@/lib/ui/audit-rows';
import { firstParam, type SearchParams } from '@/lib/ui/search-params';
import { loadOwnServer } from '../../loaders';

export const metadata: Metadata = { title: 'Server activity' };

const PAGE_SIZE = 25;
const RECENT_CHANGES = 20;

/** Calls made on one own server and the latest changes to its configuration. */
export default async function OwnServerActivityPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const { actor } = await requireUser();
  const { slug } = await params;
  const query = await searchParams;
  const server = await loadOwnServer(slug);
  const services = await getServices();
  const cursor = firstParam(query, 'cursor') ?? null;
  const pathname = `/me/servers/${server.slug}/activity`;

  let calls = await services.userInstances.listToolCalls(
    actor,
    server.id,
    {},
    { limit: PAGE_SIZE, cursor },
  );
  const notices: string[] = [];
  if (!calls.ok && cursor) {
    notices.push('The page position in the link was not valid; showing the newest calls.');
    calls = await services.userInstances.listToolCalls(actor, server.id, {}, { limit: PAGE_SIZE });
  }
  if (!calls.ok) throw new Error(calls.error.message);
  const events = await services.userInstances.listEvents(actor, server.id, {
    limit: RECENT_CHANGES,
  });
  const callViews = calls.value.items.map(toOwnCallView);
  const eventViews = events.ok ? events.value.items.map(toAdminEventView) : [];

  return (
    <div className="space-y-5">
      <Section
        title="Calls"
        description="Tool calls made on this server with your tokens, newest first. Times are UTC."
      >
        {notices.length > 0 ? (
          <p role="status" className="mb-3 text-sm text-warning">
            {notices.join(' ')}
          </p>
        ) : null}
        {callViews.length === 0 ? (
          <EmptyState
            icon={FileClock}
            title="No calls yet"
            description="Calls appear here as soon as one of your MCP clients uses this server’s endpoint."
          />
        ) : (
          <div className="space-y-3">
            <div className="-mx-4 overflow-hidden sm:-mx-5">
              <OwnCallTable views={callViews} caption={`Calls on ${server.displayName}`} />
            </div>
            <AuditPager
              label="Calls"
              pathname={pathname}
              searchParams={query}
              current={{ cursor, back: parseBack(firstParam(query, 'back')) }}
              nextCursor={calls.value.nextCursor}
            />
          </div>
        )}
      </Section>

      <Section
        title="Configuration changes"
        description={`The latest ${RECENT_CHANGES} changes to this server’s settings, newest first.`}
      >
        {eventViews.length === 0 ? (
          <EmptyState icon={History} title="No changes recorded" />
        ) : (
          <div className="-m-4 overflow-hidden rounded-b-xl sm:-m-5">
            <AdminEventTable views={eventViews} caption={`Changes to ${server.displayName}`} />
          </div>
        )}
      </Section>
    </div>
  );
}
