import { KeyRound } from 'lucide-react';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { RiskBadge } from '@/components/ui/risk-badge';
import { getServices } from '@/lib/server/container';
import { requireUser } from '@/lib/server/session';
import { formatUtc } from '@/lib/ui/access';
import { blockedPassthroughNames } from '@/lib/ui/token-reach';
import { describeAgo, describeExpiry, expiryChoice } from '@/lib/ui/token-time';
import { loadTokenServers } from './load-token-servers';
import { CreateTokenButton, TokenRowActions, TokensManager } from './tokens-manager';

export const metadata = { title: 'My tokens' };

const CHIP = 'inline-flex rounded-full px-2 py-0.5 text-xs font-medium';

export default async function TokensPage() {
  const { actor } = await requireUser();
  const services = await getServices();
  const now = new Date();

  // Granted servers and the user's own ones: both can be on a token's allow-list.
  const [listed, settings, servers] = await Promise.all([
    services.tokens.list(actor),
    services.tokens.expirySettings(),
    loadTokenServers(services, actor),
  ]);
  const tokens = listed.ok ? listed.value : [];
  const serverName = new Map(servers.map((s) => [s.id, s.name]));

  return (
    <TokensManager
      servers={servers.map((s) => ({
        id: s.id,
        name: s.owned ? `${s.name} (yours)` : s.name,
        slug: s.slug,
        ...(s.passthrough && { passthrough: true }),
      }))}
      expiry={expiryChoice(settings, now)}
      maxLifetimeDays={settings.maxLifetimeDays}
    >
      <div className="space-y-5">
        <PageHeader
          title="My tokens"
          description="Personal access tokens let MCP clients act as you. A token never allows more than your grants do. It is shown once, when you create it."
          actions={<CreateTokenButton />}
        />

        {tokens.length === 0 ? (
          <EmptyState
            icon={KeyRound}
            title="No tokens yet"
            description="Create a token to connect an MCP client such as Claude Code or Cursor."
          />
        ) : (
          <div className="overflow-hidden rounded-xl border border-border bg-surface shadow-surface">
            <div
              className="overflow-x-auto"
              tabIndex={0}
              role="region"
              aria-label="My tokens, scrollable"
            >
              <table className="w-full border-collapse text-sm">
                <caption className="sr-only">My tokens</caption>
                <thead>
                  <tr className="border-b border-separator bg-background-secondary text-left text-xs font-medium text-muted">
                    <th scope="col" className="px-3 py-2.5 font-medium">
                      Name
                    </th>
                    <th scope="col" className="hidden px-3 py-2.5 font-medium md:table-cell">
                      Created
                    </th>
                    <th scope="col" className="px-3 py-2.5 font-medium">
                      Expires
                    </th>
                    <th scope="col" className="hidden px-3 py-2.5 font-medium sm:table-cell">
                      Last used
                    </th>
                    <th scope="col" className="hidden px-3 py-2.5 font-medium lg:table-cell">
                      Restrictions
                    </th>
                    <th scope="col" className="px-3 py-2.5 text-right font-medium">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-separator">
                  {tokens.map((token) => {
                    const expiry = describeExpiry(token.expiresAt, now);
                    const label = token.name ?? 'Unnamed token';
                    const known = (token.instanceIds ?? []).flatMap(
                      (id) => serverName.get(id) ?? [],
                    );
                    const others = (token.instanceIds?.length ?? 0) - known.length;
                    // A limit below "destructive" shuts passed-through servers out.
                    const blocked = blockedPassthroughNames(
                      { maxRisk: token.maxRisk, instanceIds: token.instanceIds },
                      servers,
                    );
                    return (
                      <tr key={token.id} className="hover:bg-surface-hover">
                        <td className="px-3 py-2 align-middle">
                          <p className="font-medium text-foreground">{label}</p>
                          <code className="font-mono text-xs text-muted">{token.publicId}</code>
                        </td>
                        <td className="hidden px-3 py-2 align-middle tabular-nums whitespace-nowrap text-muted md:table-cell">
                          {formatUtc(token.createdAt)}
                        </td>
                        <td className="px-3 py-2 align-middle">
                          <div className="flex flex-wrap items-center gap-2">
                            <span>{expiry.text}</span>
                            {expiry.state === 'soon' ? (
                              <span
                                className={`${CHIP} bg-warning-soft text-warning-soft-foreground`}
                              >
                                Expires soon
                              </span>
                            ) : null}
                            {expiry.state === 'expired' ? (
                              <span
                                className={`${CHIP} bg-danger-soft text-danger-soft-foreground`}
                              >
                                Expired
                              </span>
                            ) : null}
                          </div>
                          {token.expiresAt ? (
                            <p className="text-xs tabular-nums text-muted">
                              {formatUtc(token.expiresAt)}
                            </p>
                          ) : null}
                        </td>
                        <td className="hidden px-3 py-2 align-middle whitespace-nowrap sm:table-cell">
                          {token.lastUsedAt ? (
                            <>
                              <p title={formatUtc(token.lastUsedAt)}>
                                {describeAgo(token.lastUsedAt, now)}
                              </p>
                              {token.lastUsedIp ? (
                                <p className="font-mono text-xs text-muted">{token.lastUsedIp}</p>
                              ) : null}
                            </>
                          ) : (
                            <span className="text-muted">Never used</span>
                          )}
                        </td>
                        <td className="hidden px-3 py-2 align-middle lg:table-cell">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs">
                            <span>
                              {token.instanceIds === null
                                ? 'All your servers'
                                : [...known, ...(others > 0 ? [`${others} other`] : [])].join(', ')}
                            </span>
                            {token.maxRisk ? (
                              <>
                                <span className="text-muted">up to</span>
                                <RiskBadge risk={token.maxRisk} />
                              </>
                            ) : (
                              <span className="text-muted">· no risk limit</span>
                            )}
                          </div>
                          {blocked.length > 0 ? (
                            <p className="mt-1 text-xs text-warning">
                              Cannot use {blocked.join(', ')} (passed through, needs no limit).
                            </p>
                          ) : null}
                        </td>
                        <td className="px-3 py-2 align-middle">
                          {token.status === 'active' || token.status === 'expired' ? (
                            <TokenRowActions
                              id={token.id}
                              name={label}
                              canRotate={token.status === 'active'}
                            />
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </TokensManager>
  );
}
