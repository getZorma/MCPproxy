import { ShieldAlert } from 'lucide-react';
import Link from 'next/link';
import { DataTable, type Column } from '@/components/data-table/data-table';
import { cn } from '@/components/ui/cn';
import { EmptyState } from '@/components/ui/empty-state';
import { RiskBadge } from '@/components/ui/risk-badge';
import {
  accessRows,
  countAllowedTools,
  countFullAccessServers,
  formatTimestamp,
  grantSource,
  isPassthroughInstance,
  type AccessRow,
  type ExplainInstance,
} from '@/lib/ui/identity';
import { fullAccessProblem } from '@/lib/ui/passthrough';
import { hrefWithParams, type SearchParams } from '@/lib/ui/search-params';

const COLUMNS: Column<AccessRow>[] = [
  {
    id: 'tool',
    header: 'Tool',
    cell: (row) => (
      <div className="min-w-0">
        <code className="font-mono text-xs">{row.name}</code>
        {row.title && row.title !== row.name ? (
          <div className="text-xs text-muted">{row.title}</div>
        ) : null}
      </div>
    ),
  },
  { id: 'risk', header: 'Risk', cell: (row) => <RiskBadge risk={row.risk} /> },
  {
    id: 'source',
    header: 'Comes from',
    cell: (row) => <span className="text-foreground/80">{row.sources.join(', ')}</span>,
  },
];

export interface EffectiveAccessProps {
  username: string;
  isAdmin: boolean;
  instances: ExplainInstance[];
  pathname: string;
  searchParams: SearchParams;
  destructiveOnly: boolean;
  /** Connector types of remote MCP servers: shown as full access or none, without tool rows. */
  passthroughTypes?: ReadonlySet<string>;
}

/** What the user may do on each MCP server, and which grant (direct or via a group) gives it. */
export function EffectiveAccess({
  username,
  isAdmin,
  instances,
  pathname,
  searchParams,
  destructiveOnly,
  passthroughTypes = new Set(),
}: EffectiveAccessProps) {
  const tools = countAllowedTools(instances);
  const fullServers = countFullAccessServers(instances, passthroughTypes);
  const total = tools + fullServers;
  // A passed-through server is listed even without access, so that the reason can be shown.
  const hasPassthrough = instances.some((i) => isPassthroughInstance(i, passthroughTypes));
  const toggle = (value: string | null) =>
    hrefWithParams(pathname, searchParams, { access: value });
  const segment = (active: boolean) =>
    cn(
      'rounded-md px-2.5 py-1 text-sm outline-none focus-visible:ring-2 focus-visible:ring-focus',
      active
        ? 'bg-accent-soft font-medium text-accent-soft-foreground'
        : 'text-muted hover:text-foreground',
    );

  return (
    <div className="space-y-4">
      {isAdmin ? (
        <p className="flex items-start gap-2 text-sm text-muted">
          <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          The administrator role gives no MCP access. {username} only has what is listed here, from
          explicit grants.
        </p>
      ) : null}

      {total === 0 && !hasPassthrough ? (
        <EmptyState
          title="MCP access: none"
          description={`${username} has no grants, directly or through a group, so no MCP server accepts their tokens. Add them to a group or grant access on a server.`}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm">
              MCP access to <strong>{tools}</strong> tool{tools === 1 ? '' : 's'} on{' '}
              {instances.filter((i) => accessRows(i).length > 0).length} server(s)
              {fullServers > 0 ? (
                <>
                  , and full access to <strong>{fullServers}</strong> passed-through server
                  {fullServers === 1 ? '' : 's'}
                </>
              ) : null}
              . Token limits are not applied here.
            </p>
            <nav aria-label="Filter tools" className="flex gap-1 rounded-lg bg-default p-0.5">
              <Link
                href={toggle(null)}
                aria-current={destructiveOnly ? undefined : 'true'}
                className={segment(!destructiveOnly)}
              >
                All tools
              </Link>
              <Link
                href={toggle('destructive')}
                aria-current={destructiveOnly ? 'true' : undefined}
                className={segment(destructiveOnly)}
              >
                Destructive only
              </Link>
            </nav>
          </div>

          <div className="space-y-5">
            {instances.map((instance) => {
              const rows = accessRows(instance, { destructiveOnly });
              const passthrough = isPassthroughInstance(instance, passthroughTypes);
              const problem =
                passthrough && instance.enabled && instance.fullAccess
                  ? fullAccessProblem(instance.fullAccess, 'user')
                  : null;
              return (
                <section
                  key={instance.slug}
                  aria-label={instance.displayName}
                  className="space-y-2"
                >
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <h3 className="text-sm font-semibold">
                      <Link
                        href={`/servers/${instance.slug}`}
                        className="underline-offset-2 hover:underline focus-visible:underline"
                      >
                        {instance.displayName}
                      </Link>
                    </h3>
                    <code className="font-mono text-xs text-muted">{instance.slug}</code>
                    {!instance.enabled ? (
                      <span className="text-xs text-warning">Server disabled: no access</span>
                    ) : null}
                  </div>
                  <ul
                    className="flex flex-wrap gap-1.5"
                    aria-label={`Grants on ${instance.displayName}`}
                  >
                    {instance.grants.map((grant) => (
                      <li
                        key={grant.id}
                        className="rounded-full bg-default px-2.5 py-0.5 text-xs text-default-foreground"
                      >
                        {grantSource(grant)}
                        {grant.expiresAt ? ` · until ${formatTimestamp(grant.expiresAt)}` : ''}
                      </li>
                    ))}
                  </ul>
                  {passthrough ? (
                    <p className="text-sm">
                      {!instance.enabled ? (
                        <span className="text-muted">The server is disabled.</span>
                      ) : problem ? (
                        <span className="text-warning">No access. {problem}</span>
                      ) : (
                        <>
                          <strong className="font-semibold">Full access, passed through.</strong>{' '}
                          <span className="text-muted">
                            Every tool of the remote server, unfiltered; it has no tool list here.
                          </span>
                        </>
                      )}
                    </p>
                  ) : (
                    <DataTable
                      caption={`Tools of ${instance.displayName}`}
                      columns={COLUMNS}
                      rows={rows}
                      getRowId={(row) => row.name}
                      pathname={pathname}
                      searchParams={searchParams}
                      empty={
                        <EmptyState
                          title={destructiveOnly ? 'No destructive tools' : 'No tools'}
                          description={
                            instance.enabled
                              ? 'None of the grants reaches a tool of this server right now.'
                              : 'The server is disabled.'
                          }
                        />
                      }
                    />
                  )}
                </section>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
