import Link from 'next/link';
import type { ReactNode } from 'react';
import { ServerTabs } from '@/components/servers/server-tabs';
import { CopyButton } from '@/components/ui/copy-button';
import { PageHeader } from '@/components/ui/page-header';
import { StatusDot } from '@/components/ui/status-dot';
import { TlsBadge } from '@/components/ui/tls-badge';
import { getServices } from '@/lib/server/container';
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
  await requireUser();
  const { slug } = await params;
  const server = await loadOwnServer(slug);
  const endpoint = endpointUrl((await getServices()).config.publicBaseUrl, server.slug);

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
