import { ServerOff } from 'lucide-react';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { getServices } from '@/lib/server/container';
import { requireUser } from '@/lib/server/session';
import { toMyServers } from '@/lib/ui/my-servers';
import { firstParam, type SearchParams } from '@/lib/ui/search-params';
import { expiryChoice } from '@/lib/ui/token-time';
import { ConnectWizard } from './connect-wizard';

export const metadata = { title: 'Connect' };

export default async function ConnectPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const { user } = await requireUser();
  const query = await searchParams;
  const services = await getServices();

  const [explained, settings] = await Promise.all([
    services.explainAccess(user.id),
    services.tokens.expirySettings(),
  ]);
  const servers = toMyServers(explained, services.config.publicBaseUrl);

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
          description={
            user.role === 'admin'
              ? 'Admin rights cover the dashboard only. They don’t include MCP access. Grant a server to your own account on its Access tab to connect.'
              : 'Ask an administrator to give you or one of your groups access to a server.'
          }
        />
      ) : (
        <ConnectWizard
          servers={servers.map(({ instanceId, slug, name, endpoint }) => ({
            instanceId,
            slug,
            name,
            endpoint,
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
