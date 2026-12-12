import Link from 'next/link';
import type { ReactNode } from 'react';
import { ServerTabs } from '@/components/servers/server-tabs';
import { AccessChip } from '@/components/ui/access-chip';
import { CopyButton } from '@/components/ui/copy-button';
import { PageHeader } from '@/components/ui/page-header';
import { StatusDot } from '@/components/ui/status-dot';
import { TlsBadge } from '@/components/ui/tls-badge';
import { endpointFor, loadOwnAccess, loadServer } from '@/lib/server/server-pages';
import { requireAdmin } from '@/lib/server/session';
import { healthStatus } from '@/lib/ui/server-view';

export default async function ServerLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ slug: string }>;
}) {
  // Layouts and pages render in parallel: every page loads and checks for itself as well.
  await requireAdmin();
  const { slug } = await params;
  const server = await loadServer(slug);
  const endpoint = await endpointFor(server.slug);
  const level = (await loadOwnAccess()).get(server.id) ?? 'none';

  return (
    <div className="mx-auto w-full max-w-6xl space-y-4 p-4 sm:p-6">
      <PageHeader
        title={server.displayName}
        eyebrow={
          <Link href="/servers" className="hover:underline">
            MCP servers
          </Link>
        }
        badge={
          <span className="flex flex-wrap items-center gap-2">
            <StatusDot status={healthStatus(server)} />
            {server.enabled ? null : (
              <span className="rounded-full bg-warning-soft px-2 py-0.5 text-xs font-medium text-warning-soft-foreground">
                Disabled
              </span>
            )}
            <TlsBadge mode={server.tls.mode} />
          </span>
        }
        description={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>{server.connectorDisplayName}</span>
            <span className="inline-flex items-center gap-1">
              <code className="font-mono text-xs">{endpoint}</code>
              <CopyButton value={endpoint} label="Copy endpoint" />
            </span>
            <AccessChip level={level} />
          </span>
        }
      />
      <ServerTabs slug={server.slug} />
      {children}
    </div>
  );
}
