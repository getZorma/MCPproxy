import Link from 'next/link';
import { AccessChip } from '@/components/ui/access-chip';
import { CopyButton } from '@/components/ui/copy-button';
import { RiskBadge } from '@/components/ui/risk-badge';
import { Section } from '@/components/ui/section';
import { NO_ACCESS } from '@/lib/ui/server-view';
import { FULL_ACCESS_TEXT, PASSTHROUGH_RULE } from '@/lib/ui/passthrough';
import type { BlockedServer, MyServer } from '@/lib/ui/my-servers';
import { PassthroughBadge } from './upstream-status';

/** Servers an admin granted the user access to, each with the tools the user may call. */
export function GrantedServers({ servers }: { servers: MyServer[] }) {
  return (
    <div className="space-y-5">
      {servers.map((server) => (
        <Section
          key={server.slug}
          id={`server-${server.slug}`}
          title={server.name}
          description={
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <code className="font-mono text-xs break-all">{server.endpoint}</code>
              <CopyButton value={server.endpoint} label={`Copy endpoint of ${server.name}`} />
            </span>
          }
          actions={
            <>
              {server.passthrough ? <PassthroughBadge /> : null}
              <AccessChip
                access={server.access}
                full={server.passthrough ? { allowed: true } : null}
              />
            </>
          }
        >
          <div className="space-y-3">
            <p className="text-sm text-muted">
              Access from: {server.sources.join(', ')}.{' '}
              <Link
                href={`/me/connect?server=${encodeURIComponent(server.slug)}`}
                className="text-accent underline-offset-2 hover:underline"
              >
                Connect a client
              </Link>
            </p>
            {server.passthrough ? (
              <p className="text-sm" data-testid="passthrough-access">
                <strong className="font-semibold capitalize">{FULL_ACCESS_TEXT}.</strong>{' '}
                <span className="text-muted">
                  This is a remote MCP server: you can call every tool it offers, and the gateway
                  does not filter or list them. Your client lists them itself.
                </span>
              </p>
            ) : (
              <div className="overflow-hidden rounded-lg border border-border">
                <table className="w-full border-collapse text-sm">
                  <caption className="sr-only">Tools you may use on {server.name}</caption>
                  <thead>
                    <tr className="border-b border-separator bg-background-secondary text-left text-xs text-muted">
                      <th scope="col" className="px-3 py-2 font-medium">
                        Tool
                      </th>
                      <th scope="col" className="px-3 py-2 font-medium">
                        Risk
                      </th>
                      <th scope="col" className="hidden px-3 py-2 font-medium sm:table-cell">
                        From
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-separator">
                    {server.tools.map((tool) => (
                      <tr key={tool.name}>
                        <td className="px-3 py-1.5">
                          <p className="text-foreground">{tool.title}</p>
                          <code className="font-mono text-xs break-all text-muted">
                            {tool.name}
                          </code>
                        </td>
                        <td className="px-3 py-1.5">
                          <RiskBadge risk={tool.risk} />
                        </td>
                        <td className="hidden px-3 py-1.5 text-muted sm:table-cell">
                          {tool.from.join(', ')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </Section>
      ))}
    </div>
  );
}

/**
 * Remote MCP servers an administrator shared with grants that give nothing, each with the reason
 * (typically a read or write level, or single tools, where the whole server is needed).
 */
export function BlockedServers({ servers }: { servers: BlockedServer[] }) {
  if (servers.length === 0) return null;
  return (
    <div className="space-y-5" data-testid="blocked-servers">
      {servers.map((server) => (
        <Section
          key={server.slug}
          id={`blocked-${server.slug}`}
          title={server.name}
          description={
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <code className="font-mono text-xs break-all">{server.endpoint}</code>
            </span>
          }
          actions={
            <>
              <PassthroughBadge />
              <AccessChip access={NO_ACCESS} full={{ allowed: false }} />
            </>
          }
        >
          <div className="space-y-2 text-sm">
            <p className="text-warning">{server.reason}</p>
            <p className="text-muted">Your grants here: {server.sources.join(', ')}.</p>
            <p className="text-xs text-muted">{PASSTHROUGH_RULE}</p>
          </div>
        </Section>
      ))}
    </div>
  );
}
