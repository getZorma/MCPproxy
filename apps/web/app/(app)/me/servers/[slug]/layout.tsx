import Link from 'next/link';
import type { ReactNode } from 'react';
import { ServerTabs } from '@/components/servers/server-tabs';
import { PassthroughBadge, StatusBadge } from '@/components/servers/upstream-status';
import { CopyButton } from '@/components/ui/copy-button';
import { PageHeader } from '@/components/ui/page-header';
import { StatusDot } from '@/components/ui/status-dot';
import { TlsBadge } from '@/components/ui/tls-badge';
import { getServices } from '@/lib/server/container';
import { isPassthroughType, loadUpstreamOAuth } from '@/lib/server/server-pages';
import { requireUser } from '@/lib/server/session';
import { endpointUrl } from '@/lib/ui/my-servers';
import { healthStatus } from '@/lib/ui/server-view';
import { loadOwnServer } from '../loaders';

export default async function OwnServerLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ slug: string }>;
}) {
  // Layouts and pages render in parallel: every page loads and checks for itself as well.
  const { actor } = await requireUser();
  const { slug } = await params;
  const server = await loadOwnServer(slug);
  const endpoint = endpointUrl((await getServices()).config.publicBaseUrl, server.slug);
  const passthrough = await isPassthroughType(server.connectorType);
  const oauth = passthrough ? await loadUpstreamOAuth(actor, server) : null;

  return (
    <div className="space-y-4">
      <PageHeader
        title={server.displayName}
        eyebrow={
          <Link href="/me/servers" className="hover:underline">
            My servers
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
            <span className="rounded-full bg-default px-2 py-0.5 text-xs font-medium text-default-foreground">
              Only you
            </span>
          </span>
        }
      />
      <ServerTabs slug={server.slug} scope="own" />
      {children}
    </div>
  );
}
