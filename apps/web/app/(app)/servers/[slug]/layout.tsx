import Link from 'next/link';
import type { ReactNode } from 'react';
import { ServerTabs } from '@/components/servers/server-tabs';
import { PassthroughBadge, StatusBadge } from '@/components/servers/upstream-status';
import { AccessChip } from '@/components/ui/access-chip';
import { CopyButton } from '@/components/ui/copy-button';
import { PageHeader } from '@/components/ui/page-header';
import { StatusDot } from '@/components/ui/status-dot';
import { TlsBadge } from '@/components/ui/tls-badge';
import {
  endpointFor,
  isPassthroughType,
  loadServer,
  loadUpstreamOAuth,
  ownAccessTo,
} from '@/lib/server/server-pages';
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
  const { actor } = await requireAdmin();
  const { slug } = await params;
  const server = await loadServer(slug);
  const endpoint = await endpointFor(server.slug);
  const access = await ownAccessTo(server.id);
  const passthrough = await isPassthroughType(server.connectorType);
  const oauth = passthrough ? await loadUpstreamOAuth(actor, server) : null;

  return (
    <div className="space-y-4">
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
            {passthrough ? <PassthroughBadge /> : null}
            {oauth && oauth.status !== 'authorized' ? <StatusBadge status={oauth.status} /> : null}
          </span>
        }
        description={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>{server.connectorDisplayName}</span>
            <span className="inline-flex items-center gap-1">
              <code className="font-mono text-xs">{endpoint}</code>
              <CopyButton value={endpoint} label="Copy endpoint" />
            </span>
            <AccessChip access={access.summary} full={access.full} />
          </span>
        }
      />
      <ServerTabs slug={server.slug} />
      {children}
    </div>
  );
}
