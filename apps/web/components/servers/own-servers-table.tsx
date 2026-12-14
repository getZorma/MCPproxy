import { CopyButton } from '@/components/ui/copy-button';
import { DataTable, type Column } from '@/components/data-table/data-table';
import { StatusDot } from '@/components/ui/status-dot';
import { TlsBadge } from '@/components/ui/tls-badge';
import { ServerKindLine } from './upstream-status';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { endpointUrl } from '@/lib/ui/my-servers';
import type { SearchParams } from '@/lib/ui/search-params';
import { formatUtc, healthStatus } from '@/lib/ui/server-view';
import type { UpstreamOAuthState } from '@/lib/ui/upstream-oauth';
import type { InstanceHealth } from '@zorma/core';
import type { TlsMode } from '@zorma/shared';

/** The fields of an own server the list shows (a subset of `InstanceSummaryDto`). */
export interface OwnServerRow {
  id: string;
  slug: string;
  displayName: string;
  connectorType: string;
  connectorDisplayName: string;
  config: Record<string, unknown>;
  enabled: boolean;
  health: InstanceHealth;
  tls: { mode: TlsMode };
  lastTest: { at: Date; ok: boolean } | null;
  toolCounts: { total: number; enabled: number };
}

export interface OwnServersTableProps {
  servers: OwnServerRow[];
  publicBaseUrl: string;
  searchParams: SearchParams;
  empty: ReactNode;
  /** Connector types of remote MCP servers: they show "passed through" instead of tool counts. */
  passthroughTypes?: ReadonlySet<string>;
  /** OAuth state per server id, for the servers that use OAuth. */
  oauthStates?: ReadonlyMap<string, UpstreamOAuthState>;
}

/** The signed-in user's own MCP servers: health, endpoint and state per server. */
export function OwnServersTable({
  servers,
  publicBaseUrl,
  searchParams,
  empty,
  passthroughTypes = new Set(),
  oauthStates = new Map(),
}: OwnServersTableProps) {
  const columns: Column<OwnServerRow>[] = [
    {
      id: 'name',
      header: 'Server',
      cell: (s) => (
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href={`/me/servers/${s.slug}/overview`}
              className="font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline"
            >
              {s.displayName}
            </Link>
            <TlsBadge mode={s.tls.mode} />
          </div>
          <ServerKindLine
            connectorDisplayName={s.connectorDisplayName}
            passthrough={passthroughTypes.has(s.connectorType)}
            config={s.config}
            oauthState={oauthStates.get(s.id)}
          />
        </div>
      ),
    },
    {
      id: 'endpoint',
      header: 'Endpoint',
      cell: (s) => (
        <span className="inline-flex items-center gap-1">
          <code className="font-mono text-xs break-all">/mcp/{s.slug}</code>
          <CopyButton
            value={endpointUrl(publicBaseUrl, s.slug)}
            label={`Copy endpoint of ${s.displayName}`}
          />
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
      cell: (s) =>
        passthroughTypes.has(s.connectorType) ? (
          <span className="text-muted">Passed through</span>
        ) : (
          <span className="tabular-nums">
            {s.toolCounts.enabled}
            <span className="text-muted"> / {s.toolCounts.total}</span>
            <span className="sr-only"> tools enabled</span>
          </span>
        ),
      hideBelow: 'lg',
    },
  ];

  return (
    <DataTable
      caption="Your own MCP servers"
      columns={columns}
      rows={servers}
      getRowId={(s) => s.id}
      pathname="/me/servers"
      searchParams={searchParams}
      empty={empty}
    />
  );
}
