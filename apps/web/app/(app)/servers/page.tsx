import { Alert } from '@heroui/react';
import { buttonVariants } from '@heroui/styles';
import { Plus, Server } from 'lucide-react';
import Link from 'next/link';
import { DataTable, type Column } from '@/components/data-table/data-table';
import { AccessChip } from '@/components/ui/access-chip';
import { cn } from '@/components/ui/cn';
import { CopyButton } from '@/components/ui/copy-button';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { StatusDot } from '@/components/ui/status-dot';
import { TlsBadge } from '@/components/ui/tls-badge';
import { getServices } from '@/lib/server/container';
import { loadOwnAccess } from '@/lib/server/server-pages';
import { requireAdmin } from '@/lib/server/session';
import type { SearchParams } from '@/lib/ui/search-params';
import { formatUtc, healthStatus } from '@/lib/ui/server-view';

export const metadata = { title: 'MCP servers' };

const newServerLink = cn(buttonVariants({ variant: 'primary', size: 'sm' }));

export default async function ServersPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const { actor } = await requireAdmin();
  const services = await getServices();
  const result = await services.instances.listInstances(actor);
  const servers = result.ok ? result.value : [];
  const access = await loadOwnAccess();
  const base = services.config.publicBaseUrl;
  const insecure = servers.filter((s) => s.tls.mode === 'insecure');

  const columns: Column<(typeof servers)[number]>[] = [
    {
      id: 'name',
      header: 'Server',
      cell: (s) => (
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href={`/servers/${s.slug}/overview`}
              className="font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline"
            >
              {s.displayName}
            </Link>
            <TlsBadge mode={s.tls.mode} />
          </div>
          <p className="text-xs text-muted">{s.connectorDisplayName}</p>
        </div>
      ),
    },
    {
      id: 'endpoint',
      header: 'Endpoint',
      cell: (s) => (
        <span className="inline-flex items-center gap-1">
          <code className="font-mono text-xs">/mcp/{s.slug}</code>
          <CopyButton value={`${base}/mcp/${s.slug}`} label={`Copy endpoint of ${s.displayName}`} />
        </span>
      ),
      hideBelow: 'md',
    },
    {
      id: 'health',
      header: 'Health',
      cell: (s) => (
        <div className="space-y-0.5">
          <StatusDot status={healthStatus(s)} />
          <p className="text-xs text-muted">
            {s.lastTest ? `Tested ${formatUtc(s.lastTest.at)}` : 'Never tested'}
          </p>
        </div>
      ),
    },
    {
      id: 'state',
      header: 'State',
      cell: (s) =>
        s.enabled ? (
          <span className="text-foreground">Enabled</span>
        ) : (
          <span className="text-warning">Disabled</span>
        ),
      hideBelow: 'sm',
    },
    {
      id: 'tools',
      header: 'Tools',
      cell: (s) => (
        <span className="tabular-nums">
          {s.toolCounts.enabled}
          <span className="text-muted"> / {s.toolCounts.total}</span>
          <span className="sr-only"> tools enabled</span>
        </span>
      ),
      hideBelow: 'lg',
    },
    {
      id: 'access',
      header: 'Your access',
      cell: (s) => <AccessChip level={access.get(s.id) ?? 'none'} />,
      hideBelow: 'lg',
    },
  ];

  return (
    <div className="mx-auto w-full max-w-6xl space-y-5 p-4 sm:p-6">
      <PageHeader
        title="MCP servers"
        description="Each server connects one system and is served at its own endpoint."
        badge={
          servers.length > 0 ? (
            <span className="rounded-full bg-default px-2 py-0.5 text-xs font-medium text-default-foreground">
              {servers.length}
            </span>
          ) : undefined
        }
        actions={
          servers.length > 0 ? (
            <Link href="/servers/new" className={newServerLink}>
              <Plus className="size-4" aria-hidden /> New server
            </Link>
          ) : undefined
        }
      />

      {insecure.length > 0 ? (
        <Alert status="warning" data-testid="insecure-banner">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>
              {insecure.length} {insecure.length === 1 ? 'server uses' : 'servers use'} insecure TLS
            </Alert.Title>
            <Alert.Description>
              The gateway does not verify the certificate of{' '}
              {insecure.map((s) => s.displayName).join(', ')}. Anyone on that network path could
              read or change what is sent, including the API token. Pin the certificate or add the
              CA in the server&apos;s settings.
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}

      <DataTable
        caption="MCP servers"
        columns={columns}
        rows={servers}
        getRowId={(s) => s.id}
        pathname="/servers"
        searchParams={await searchParams}
        empty={
          <EmptyState
            icon={Server}
            title="No MCP servers yet"
            description="Create a server to expose a system, such as a Proxmox cluster, to your users through MCP."
          >
            <Link href="/servers/new" className={newServerLink}>
              Create your first MCP server
            </Link>
          </EmptyState>
        }
      />
    </div>
  );
}
