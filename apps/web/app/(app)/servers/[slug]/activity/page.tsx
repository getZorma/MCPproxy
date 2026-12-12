import { buttonVariants } from '@heroui/styles';
import { ExternalLink, FileClock } from 'lucide-react';
import Link from 'next/link';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { CountTiles } from '@/components/audit/count-tiles';
import { ToolCallTable } from '@/components/audit/tool-call-table';
import { EmptyState } from '@/components/ui/empty-state';
import { Section } from '@/components/ui/section';
import { countServerCalls } from '@/lib/server/audit-query';
import { getServices } from '@/lib/server/container';
import { requireAdmin } from '@/lib/server/session';
import { toToolCallView } from '@/lib/ui/audit-rows';

export const metadata: Metadata = { title: 'Server activity' };

const RECENT = 25;
const DAY_MS = 24 * 3_600_000;

/** Recent calls of one server, a 24 hour summary and a link to the filtered audit log. */
export default async function ServerActivityPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { actor } = await requireAdmin();
  const { slug } = await params;
  const services = await getServices();

  const instance = await services.instances.getInstance(actor, slug);
  if (!instance.ok) notFound();
  const id = instance.value.id;

  const [recent, counts] = await Promise.all([
    services.auditLog.recentCallsForInstance(actor, id, RECENT),
    countServerCalls(id, DAY_MS),
  ]);
  if (!recent.ok) throw new Error(recent.error.message);
  const views = recent.value.map(toToolCallView);
  const auditHref = `/audit?server=${encodeURIComponent(instance.value.slug)}`;

  return (
    <div className="space-y-5">
      <CountTiles counts={counts} windowLabel="last 24 hours" />

      <Section
        title="Recent calls"
        description={`The latest ${RECENT} calls to this server, newest first. Times are UTC.`}
        actions={
          <Link href={auditHref} className={buttonVariants({ variant: 'secondary', size: 'sm' })}>
            <ExternalLink className="size-4" aria-hidden />
            Open in audit log
          </Link>
        }
      >
        {views.length === 0 ? (
          <EmptyState
            icon={FileClock}
            title="No calls yet"
            description="Calls appear here as soon as a client uses this server’s endpoint."
          />
        ) : (
          <div className="-m-4 overflow-hidden rounded-b-xl sm:-m-5">
            <ToolCallTable views={views} caption="Recent calls of this server" />
          </div>
        )}
      </Section>
    </div>
  );
}
