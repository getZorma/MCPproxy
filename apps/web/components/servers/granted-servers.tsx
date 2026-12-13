import Link from 'next/link';
import { AccessChip } from '@/components/ui/access-chip';
import { CopyButton } from '@/components/ui/copy-button';
import { RiskBadge } from '@/components/ui/risk-badge';
import { Section } from '@/components/ui/section';
import type { MyServer } from '@/lib/ui/my-servers';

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
          actions={<AccessChip access={server.access} />}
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
                        <code className="font-mono text-xs break-all text-muted">{tool.name}</code>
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
          </div>
        </Section>
      ))}
    </div>
  );
}
