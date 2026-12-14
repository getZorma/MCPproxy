import { buttonVariants } from '@heroui/styles';
import { ServerOff } from 'lucide-react';
import Link from 'next/link';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { getServices } from '@/lib/server/container';
import { requireUser } from '@/lib/server/session';
import { firstParam, type SearchParams } from '@/lib/ui/search-params';
import { expiryChoice } from '@/lib/ui/token-time';
import { loadTokenServers } from '../tokens/load-token-servers';
import { ConnectWizard } from './connect-wizard';

export const metadata = { title: 'Connect' };

export default async function ConnectPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const { user, actor } = await requireUser();
  const query = await searchParams;
  const services = await getServices();

  const [listed, settings, limits] = await Promise.all([
    loadTokenServers(services, actor),
    services.tokens.expirySettings(),
    services.userInstances.limits(actor),
  ]);
  const canCreateOwn = limits.ok && limits.value.enabled;
  // A switched-off own server answers 404, so there is nothing to connect to yet.
  const servers = listed.filter((s) => s.enabled);

  return (
    <div className="space-y-5">
      <PageHeader
        title="Connect a client"
        description="Set up Claude Code, Cursor, VS Code, Claude Desktop or any HTTP client for one of your servers."
      />
      {servers.length === 0 ? (
        <EmptyState
          icon={ServerOff}
          title="You don’t have access to any server yet"
          description={[
            user.role === 'admin'
              ? 'Admin rights cover the dashboard only. They don’t include MCP access. Grant a server to your own account on its Access tab to connect.'
              : 'Ask an administrator to give you or one of your groups access to a server.',
            canCreateOwn ? 'You can also add a server of your own under My servers.' : null,
          ]
            .filter(Boolean)
            .join(' ')}
        >
          {canCreateOwn ? (
            <Link
              href="/me/servers"
              className={buttonVariants({ variant: 'secondary', size: 'sm' })}
            >
              Go to My servers
            </Link>
          ) : null}
        </EmptyState>
      ) : (
        <ConnectWizard
          servers={servers.map(({ id, slug, name, endpoint, owned, passthrough }) => ({
            instanceId: id,
            slug,
            name,
            endpoint,
            owned,
            ...(passthrough && { passthrough: true }),
          }))}
          {...(firstParam(query, 'server') && {
            initialSlug: firstParam(query, 'server') as string,
          })}
          expiry={expiryChoice(settings, new Date())}
          maxLifetimeDays={settings.maxLifetimeDays}
        />
      )}
    </div>
  );
}
